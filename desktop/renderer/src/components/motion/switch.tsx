"use client";
// beui.dev/components/motion/switch

import { animate, motion, MotionConfig, useReducedMotion } from "motion/react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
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
  const trackRef = useRef<HTMLButtonElement>(null);
  // The travel is measured from the real boxes, so a density that scales the track and thumb
  // together still lands the thumb at the far edge instead of overshooting or stopping short.
  const [travel, setTravel] = useState(THUMB_TRAVEL);
  const reduce = useReducedMotion();
  const [isPressed, setIsPressed] = useState(false);
  /**
   * Nexon addition: only the person's own click travels. A `checked` that changes any other way —
   * the page mounting, the saved value arriving from the service, another control setting it —
   * puts the thumb and the track where they belong at once. Otherwise every settings page that
   * loads what was saved showed each of its switches sliding in from the left.
   *
   * `ownClick` says the change being rendered came from this switch. `animated` is set in the same
   * render in which `checked` changed, so the colour's transition class and the thumb's spring are
   * both in place when the change is committed, and it stays as it is until the next change: a
   * render that has nothing to do with `checked` cannot cut an animation short.
   */
  const ownClick = useRef(false);
  const [seen, setSeen] = useState(checked);
  const [animated, setAnimated] = useState(false);
  if (seen !== checked) {
    setSeen(checked);
    setAnimated(ownClick.current);
    ownClick.current = false;
  }

  useLayoutEffect(() => {
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!track || !thumb) return;
    const measure = () => {
      const style = getComputedStyle(track);
      const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const next = Math.max(0, track.getBoundingClientRect().width - padding - thumb.getBoundingClientRect().width);
      setTravel((current) => (Math.abs(current - next) > 0.25 ? next : current));
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(track);
    observer?.observe(thumb);
    return () => observer?.disconnect();
  }, []);

  // Disabled shake feedback when pressed. The shake is an offset from where the thumb rests, so it
  // ends where it began whatever the switch's state.
  useEffect(() => {
    if (!thumbRef.current || reduce) return;
    if (disabled && isPressed) {
      const rest = checked ? travel : 0;
      animate(
        thumbRef.current,
        { x: [rest, rest - 2, rest + 2, rest - 1, rest] },
        { delay: 0.2, duration: 0.6 },
      );
    }
  }, [disabled, isPressed, reduce, checked, travel]);

  const squish = !disabled && isPressed && !reduce;

  return (
    <MotionConfig transition={reduce ? { duration: 0 } : THUMB_SPRING}>
      <span className={cn("inline-flex items-center gap-3", className)}>
        <motion.button
          ref={trackRef}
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
            ownClick.current = true;
            onCheckedChange(!checked);
          }}
          onPointerDown={() => setIsPressed(true)}
          onPointerUp={() => setIsPressed(false)}
          onPointerLeave={() => setIsPressed(false)}
          initial={false}
          data-state={checked ? "checked" : "unchecked"}
          className={cn(
            "group peer inline-flex h-7 w-12 shrink-0 cursor-pointer items-center justify-start px-1 rounded-full outline-none",
            animated && "transition-colors duration-200",
            "   ",
            "disabled:cursor-not-allowed disabled:opacity-60",
            checked ? "bg-primary hover:bg-primary/90" : "bg-muted-foreground/60 hover:bg-muted-foreground/75",
          )}
        >
          {/* Nexon addition: the thumb travels by its own `x`, not by `layout`. With `layout`, every
              reflow of the page around the switch — an editor opening above the row, a row added or
              removed — made Motion animate the thumb from where the row used to be, so each switch
              in a list dropped in from above on the heavy spring. The travel is the switch's own
              business; the page moving is not. */}
          <motion.div
            ref={thumbRef}
            initial={false}
            animate={{
              x: checked ? travel : 0,
              scale: squish ? 0.9 : 1,
              // A value that arrived rather than being clicked is drawn where it belongs at once.
              ...(animated ? {} : { transition: { duration: 0 } }),
            }}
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
