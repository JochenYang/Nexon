"use client";
// beui.dev/components/motion/tilt-card

import { motion, type MotionStyle, useMotionTemplate, useMotionValue, useReducedMotion, useSpring } from "motion/react";
import type { MouseEventHandler, ReactNode } from "react";
import { SPRING_MOUSE } from "@/lib/ease";
import { useHoverCapable } from "@/lib/hooks/use-hover-capable";
import { cn } from "@/lib/utils";

export interface TiltProps {
  /** Tilt range edge to edge, in degrees, so each edge leans half of it. Default: 12 */
  max?: number;
  /** Shows a soft highlight that follows the pointer. Default: true */
  glare?: boolean;
}

/**
 * The lean of a surface toward the pointer, as props any element can take: `style` carries the
 * transform, the two handlers drive it, and `glare` is the highlight to render inside the surface.
 * `TiltCard` is this on a card of its own; a surface that is already the visible card (a modal
 * panel) spreads the props itself, so the whole card leans instead of a card nested inside it.
 */
export function useTilt({ max = 12, glare = true }: TiltProps = {}) {
  const reduce = useReducedMotion();
  const canHover = useHoverCapable();
  // Decorative cursor-follow: skip on touch (phantom hover) and reduced motion.
  const enabled = !reduce && canHover;
  const rx = useMotionValue(0);
  const ry = useMotionValue(0);
  const gx = useMotionValue(50);
  const gy = useMotionValue(50);

  const srx = useSpring(rx, SPRING_MOUSE);
  const sry = useSpring(ry, SPRING_MOUSE);

  const onMouseMove: MouseEventHandler<HTMLElement> = (event) => {
    if (!enabled) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const px = (event.clientX - rect.left) / rect.width;
    const py = (event.clientY - rect.top) / rect.height;
    ry.set((px - 0.5) * max);
    rx.set((0.5 - py) * max);
    gx.set(px * 100);
    gy.set(py * 100);
  };

  const onMouseLeave: MouseEventHandler<HTMLElement> = () => {
    rx.set(0);
    ry.set(0);
  };

  const transform = useMotionTemplate`perspective(1000px) rotateX(${srx}deg) rotateY(${sry}deg)`;
  const glareBg = useMotionTemplate`radial-gradient(circle at ${gx}% ${gy}%, var(--foreground), transparent 50%)`;

  return {
    enabled,
    // Only the transform: the surface clips what it holds, so a 3D context for its children would
    // be flattened anyway.
    style: { transform } as MotionStyle,
    onMouseMove,
    onMouseLeave,
    glare: glare && enabled ? (
      <motion.div
        aria-hidden
        style={{ background: glareBg }}
        className="pointer-events-none absolute inset-0 opacity-15"
      />
    ) : null,
  };
}

export interface TiltCardProps extends TiltProps {
  children: ReactNode;
  /** Classes merged onto the root element. */
  className?: string;
}

export function TiltCard({ children, max = 12, glare = true, className }: TiltCardProps) {
  const tilt = useTilt({ max, glare });

  return (
    <motion.div
      onMouseMove={tilt.onMouseMove}
      onMouseLeave={tilt.onMouseLeave}
      style={tilt.style}
      className={cn("relative overflow-hidden rounded-2xl will-change-transform", className)}
    >
      {children}
      {tilt.glare}
    </motion.div>
  );
}
