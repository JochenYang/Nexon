import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

/**
 * The Nexon mark: one continuous stroke up the left stem, across the diagonal and up the right
 * stem, with the coral dot at its lower right. The geometry is `desktop/build/nexon-mark.svg`;
 * the stroke takes `currentColor` so it follows the theme and the dot stays the brand accent.
 */
const STROKE = "M29 25.5 C27.5 44 27.5 75 29 94 C47 78 73 42 91 25.5 C92.5 44 92.5 75 91 94";
const ACCENT = "#E4775D";

export function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 120 120" fill="none" className={cn("shrink-0", className)} aria-hidden="true">
      <path d={STROKE} stroke="currentColor" strokeWidth="8.5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="108" cy="94" r="3.5" fill={ACCENT} />
    </svg>
  );
}

/**
 * The opening animation, as `desktop/build/nexon-animated.svg` draws it: the stroke is written in
 * one pass, the dot pops in with slight overlap as the pen lifts, then the wordmark glides in.
 * Reduced motion shows the finished lockup at once.
 *
 * The stroke is one round-capped path normalized with `pathLength` so the tip is round from the
 * first frame and never swaps at the end. Its easing keeps smooth arrival speed through the final
 * stem instead of stalling into sub-pixel steps, and the splash container is layer-isolated so
 * background service hydration cannot hitch the final frames.
 */
const SPLASH_HOLD_MS = 550;
const SPLASH_FADE_MS = 500;
const SPLASH_FALLBACK_START_MS = 3000;

export function Splash({ tagline, onDone }: { tagline: string; onDone: () => void }) {
  const [gone, setGone] = useState(false);
  // The caller's `onDone` is a fresh arrow on every render; a ref keeps the timers from restarting.
  const done = useRef(onDone);
  done.current = onDone;
  const exitingRef = useRef(false);
  const timersRef = useRef<number[]>([]);

  const scheduleExit = (holdMs: number, fadeMs = SPLASH_FADE_MS) => {
    if (exitingRef.current) return;
    exitingRef.current = true;
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current = [
      window.setTimeout(() => setGone(true), holdMs),
      window.setTimeout(() => done.current(), holdMs + fadeMs),
    ];
  };

  useEffect(() => {
    // Reduced motion shows the finished lockup at once, so it must not hold the app for the animation.
    const reduce = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    if (reduce) {
      scheduleExit(250, 350);
    } else {
      // Safety net when the window is hidden and CSS animations pause before firing `animationend`.
      timersRef.current = [
        window.setTimeout(() => scheduleExit(0), SPLASH_FALLBACK_START_MS),
      ];
    }
    return () => {
      for (const id of timersRef.current) window.clearTimeout(id);
      timersRef.current = [];
    };
  }, []);

  return (
    <div
      style={{ contain: "strict" }}
      className={cn(
        "fixed inset-0 z-50 flex items-center justify-center bg-paper transition-opacity duration-500 transform-gpu will-change-[opacity]",
        "dark:bg-background",
        gone && "pointer-events-none opacity-0",
      )}
      aria-hidden="true"
    >
      <div className="relative flex size-full flex-col items-center justify-center px-6">
        <style>{`
          .nexon-draw {
            stroke-dasharray: 1;
            stroke-dashoffset: 1;
            opacity: 0;
            will-change: stroke-dashoffset, opacity;
            animation: nexon-draw 1.35s cubic-bezier(.38,.04,.58,.84) 80ms both;
          }
          .nexon-accent {
            opacity: 0;
            transform-box: fill-box;
            transform-origin: center;
            transform: scale(.65);
            will-change: opacity, transform;
            animation: nexon-accent-in 320ms cubic-bezier(.22,1,.36,1) 1.28s both;
          }
          .nexon-wordmark {
            opacity: 0;
            transform: translate3d(-8px, 0, 0);
            will-change: opacity, transform;
            animation: nexon-wordmark-in 420ms cubic-bezier(.22,1,.36,1) 1.38s both;
          }
          .nexon-tagline {
            opacity: 0;
            transform: translate3d(0, 6px, 0);
            will-change: opacity, transform;
            animation: nexon-fade-up 400ms cubic-bezier(.22,1,.36,1) 1.48s both;
          }
          .nexon-motto {
            opacity: 0;
            transform: translate3d(0, 6px, 0);
            will-change: opacity, transform;
            animation: nexon-fade-up 420ms cubic-bezier(.22,1,.36,1) 1.6s both;
          }
          @keyframes nexon-draw {
            0% { stroke-dashoffset: 1; opacity: 0 }
            4% { opacity: 1 }
            100% { stroke-dashoffset: 0; opacity: 1 }
          }
          @keyframes nexon-accent-in {
            to { opacity: 1; transform: scale(1) }
          }
          @keyframes nexon-wordmark-in {
            to { opacity: 1; transform: translate3d(0, 0, 0) }
          }
          @keyframes nexon-fade-up {
            to { opacity: 1; transform: translate3d(0, 0, 0) }
          }
          @media (prefers-reduced-motion: reduce) {
            .nexon-draw { animation: none; stroke-dashoffset: 0; opacity: 1; will-change: auto }
            .nexon-accent, .nexon-wordmark, .nexon-tagline, .nexon-motto { animation: none; opacity: 1; transform: none; will-change: auto }
          }
        `}</style>
        <div className="flex flex-col items-center text-center">
          <div className="flex items-center gap-3 text-ink dark:text-paper sm:gap-4">
            <svg
              viewBox="0 0 120 120"
              fill="none"
              className="size-24 -mx-3 shrink-0 transform-gpu sm:size-28 sm:-mx-4"
              role="img"
              aria-label="Nexon"
            >
              <path className="nexon-draw" pathLength={1} d={STROKE} stroke="currentColor" strokeWidth="8.5" strokeLinecap="round" strokeLinejoin="round" />
              {/* This single coral dot is an intentional brand accent, not a stroke endpoint. */}
              <circle className="nexon-accent" cx="108" cy="94" r="3.5" fill={ACCENT} />
            </svg>
            <span className="nexon-wordmark font-sans text-6xl font-[650] leading-none tracking-[-0.045em] text-ink dark:text-paper sm:text-7xl">
              Nexon
            </span>
          </div>
          <p className="nexon-tagline mt-4 font-sans text-base font-normal tracking-[0.14em] text-tertiary sm:mt-5 sm:text-lg">
            {tagline}
          </p>
        </div>
        <div
          className="nexon-motto pointer-events-none absolute inset-x-0 bottom-10 flex justify-center sm:bottom-12"
          onAnimationEnd={(event) => {
            if (event.animationName === "nexon-fade-up" && event.currentTarget.classList.contains("nexon-motto")) {
              scheduleExit(SPLASH_HOLD_MS);
            }
          }}
        >
          <span
            lang="zh-Hant"
            className="pl-[0.42em] font-sans text-xs font-medium tracking-[0.42em] text-ink/50 dark:text-paper/50 sm:text-sm"
          >
            無限進步
          </span>
        </div>
      </div>
    </div>
  );
}
