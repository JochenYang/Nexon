"use client";
// beui.dev/components/motion/switch

import { animate, motion, MotionConfig, useReducedMotion } from "motion/react";
import { useEffect, useId, useRef, useState } from "react";
import { useSound } from "@/lib/sound";
import { toggleOffSound, toggleOnSound } from "@/lib/sounds/toggle";
import { cn } from "@/lib/utils";

// Heavy, deliberate thumb - high mass keeps the travel weighty without wobble.
const THUMB_SPRING = { type: "spring", stiffness: 800, damping: 80, mass: 4 } as const;
// How far the thumb travels: the track is `w-12 px-1` and the thumb `w-5`, so 48 - 8 - 20.
const THUMB_TRAVEL = 20;

export interface SwitchProps {
  /** Whether the switch is on. */
  checked: boolean;
  /** Called with the new state when the switch is toggled. */
  onCheckedChange: (checked: boolean) => void;
  /** Dims the switch and stops it from toggling. */
  disabled?: boolean;
  /** Visible text beside the switch, also its accessible name. */
  label?: string;
  /** Accessible name when there is no visible `label`. */
  ariaLabel?: string;
  /** Play a rising blip on, a falling one off. Off by default; a `SoundProvider` can mute it app-wide. */
  sound?: boolean;
  /** Classes merged onto the root element. */
  className?: string;
}

export function Switch({
  checked,
  onCheckedChange,
  disabled,
  label,
  ariaLabel,
  sound = false,
  className,
}: SwitchProps) {
  const id = useId();
  const playOn = useSound(toggleOnSound, { enabled: sound });
  const playOff = useSound(toggleOffSound, { enabled: sound });
  const thumbRef = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const [isPressed, setIsPressed] = useState(false);

  // Disabled shake feedback when pressed. The shake is an offset from where the thumb rests, so it
  // ends where it began whatever the switch's state.
  useEffect(() => {
    if (!thumbRef.current || reduce) return;
    if (disabled && isPressed) {
      const rest = checked ? THUMB_TRAVEL : 0;
      animate(
        thumbRef.current,
        { x: [rest, rest - 2, rest + 2, rest - 1, rest] },
        { delay: 0.2, duration: 0.6 },
      );
    }
  }, [disabled, isPressed, reduce, checked]);

  const squish = !disabled && isPressed && !reduce;

  return (
    <MotionConfig transition={reduce ? { duration: 0 } : THUMB_SPRING}>
      <span className={cn("inline-flex items-center gap-3", className)}>
        <motion.button
          id={id}
          type="button"
          role="switch"
          aria-checked={checked}
          aria-label={ariaLabel}
          disabled={disabled}
          onClick={() => {
            if (disabled) return;
            if (checked) playOff();
            else playOn();
            onCheckedChange(!checked);
          }}
          onPointerDown={() => setIsPressed(true)}
          onPointerUp={() => setIsPressed(false)}
          onPointerLeave={() => setIsPressed(false)}
          initial={false}
          data-state={checked ? "checked" : "unchecked"}
          className={cn(
            "group peer inline-flex h-7 w-12 shrink-0 cursor-pointer items-center justify-start px-1 rounded-full outline-none transition-colors duration-200",
            "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
            "disabled:cursor-not-allowed disabled:opacity-60",
            checked ? "bg-primary" : "bg-muted-foreground/60",
          )}
        >
          {/* Nexon addition: the thumb travels by its own `x`, not by `layout`. With `layout`, every
              reflow of the page around the switch — an editor opening above the row, a row added or
              removed — made Motion animate the thumb from where the row used to be, so each switch
              in a list dropped in from above on the heavy spring. The travel is the switch's own
              business; the page moving is not. */}
          <motion.div
            ref={thumbRef}
            animate={{ x: checked ? THUMB_TRAVEL : 0, scale: squish ? 0.9 : 1 }}
            className="pointer-events-none block h-5 w-5 rounded-full bg-background shadow-md"
          >
            {/* Stretch toward the destination while active. */}
            <div
              className={cn(
                "size-5",
                squish && (checked ? "ml-1" : "mr-1"),
              )}
            />
          </motion.div>
        </motion.button>
        {label ? (
          <label htmlFor={id} className="cursor-pointer text-sm text-foreground">
            {label}
          </label>
        ) : null}
      </span>
    </MotionConfig>
  );
}
