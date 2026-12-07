import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

/**
 * The Nexon mark: one continuous stroke up the left stem, across the diagonal and up the right
 * stem, with the coral dot at its lower right. The geometry is `desktop/build/nexon-mark.svg`;
 * the stroke takes `currentColor` so it follows the theme and the dot stays the brand accent.
 */
const STROKE = "M29 25.5 C27.5 44 27.5 75 29 94 C47 78 73 42 91 25.5 C92.5 44 92.5 75 91 94";
const ACCENT = "#E4775D";
/** The wordmark's face, as `nexon-logo.svg` sets it. */
const WORDMARK_FONT = "Inter, Manrope, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";
const TAGLINE_FONT = "'Noto Sans SC', 'Microsoft YaHei', sans-serif";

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
 * one pass, the dot pops in, then the wordmark and its tagline appear. Reduced motion shows the
 * finished lockup at once.
 *
 * The stroke is one round-capped path whose dash length is normalized with `pathLength`, so the
 * pen's tip is round from the first frame and nothing is swapped in when it stops. The earlier
 * version drew a flat-capped dash and replaced it with a round-capped copy at the end, after an
 * easing that wrote the last 200 ms at under a fifth of a pixel per frame: the pen crawled and
 * then the tip popped. The easing here still moves when the pen stops; the round dot a dash leaves
 * at its first point fades in over the first frames.
 */
export function Splash({ tagline, onDone }: { tagline: string; onDone: () => void }) {
  const [gone, setGone] = useState(false);
  // The caller's `onDone` is a fresh arrow on every render; a ref keeps the timers from restarting.
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    // Reduced motion shows the finished lockup at once, so it must not hold the app for the animation.
    const reduce = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    const first = setTimeout(() => setGone(true), reduce ? 250 : 2900);
    const second = setTimeout(() => done.current(), reduce ? 600 : 3400);
    return () => {
      clearTimeout(first);
      clearTimeout(second);
    };
  }, []);
  return (
    <div
      className={cn(
        "fixed inset-0 z-50 flex items-center justify-center bg-paper transition-opacity duration-500",
        "dark:bg-background",
        gone && "pointer-events-none opacity-0",
      )}
      aria-hidden="true"
    >
      <svg viewBox="0 0 440 120" fill="none" className="h-24 w-auto text-ink dark:text-paper" role="img" aria-label="Nexon">
        <style>{`
          .nexon-draw { stroke-dasharray: 1; stroke-dashoffset: 1; opacity: 0; animation: nexon-draw 2s cubic-bezier(.4,0,.6,.9) 120ms forwards; }
          .nexon-accent { opacity: 0; transform-box: fill-box; transform-origin: center; transform: scale(.72); animation: nexon-accent-in 260ms cubic-bezier(.2,.8,.2,1) 2.2s forwards; }
          .nexon-wordmark { opacity: 0; animation: nexon-appear 420ms ease-out 2.42s forwards; }
          @keyframes nexon-draw {
            0% { stroke-dashoffset: 1; opacity: 0 }
            4% { opacity: 1 }
            100% { stroke-dashoffset: 0; opacity: 1 }
          }
          @keyframes nexon-accent-in { to { opacity: 1; transform: scale(1) } }
          @keyframes nexon-appear { to { opacity: 1 } }
          @media (prefers-reduced-motion: reduce) {
            .nexon-draw { animation: none; stroke-dashoffset: 0; opacity: 1 }
            .nexon-accent, .nexon-wordmark { animation: none; opacity: 1; transform: none }
          }
        `}</style>
        <path className="nexon-draw" pathLength={1} d={STROKE} stroke="currentColor" strokeWidth="8.5" strokeLinecap="round" strokeLinejoin="round" />
        {/* This single coral dot is an intentional brand accent, not a stroke endpoint. */}
        <circle className="nexon-accent" cx="108" cy="94" r="3.5" fill={ACCENT} />
        <g className="nexon-wordmark">
          <text x="145" y="68" fill="currentColor" fontFamily={WORDMARK_FONT} fontSize="47" fontWeight="650" letterSpacing="-2.2">Nexon</text>
          <text x="148" y="94" fill="currentColor" className="text-tertiary" fontFamily={TAGLINE_FONT} fontSize="13" fontWeight="400" letterSpacing="1.1">{tagline}</text>
        </g>
      </svg>
    </div>
  );
}
