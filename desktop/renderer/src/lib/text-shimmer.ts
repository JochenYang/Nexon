import type { CSSProperties } from "react";

// The reduced-motion rule travels with the component. The site's globals.css calms CSS
// animation globally, but the registry bundles imports only, so an installed
// copy never receives that reset.
//
// `!important` because the sweep is an inline style, which outranks a plain rule
// in a media query. It selects a marker class carried by TEXT_SHIMMER_CLASS_NAME
// so it also reaches consumers that build their own span out of these exports.
export const TEXT_SHIMMER_KEYFRAMES =
  "@keyframes beui-text-shimmer{from{background-position:100% center}to{background-position:0% center}}" +
  "@media (prefers-reduced-motion: reduce){.beui-text-shimmer{animation:none !important}}";

// Nexon: calm one-way sheen over muted text (the wording reads as scrolling text being lit):
// a narrow foreground-tinted band whose half-width follows the phrase length and whose edges
// lean at 110°, crossing once per cycle on a 250% strip. A broad gradient wave repainting the
// whole phrase read as a color pulse, not a sweep.
export const TEXT_SHIMMER_CLASS_NAME =
  "beui-text-shimmer inline-block [contain:layout_paint] will-change-[background-position] bg-[length:250%_100%,auto] bg-clip-text text-transparent [background-repeat:no-repeat] [background-image:linear-gradient(110deg,transparent_calc(50%_-_var(--shimmer-spread,24px)),var(--foreground)_50%,transparent_calc(50%_+_var(--shimmer-spread,24px))),linear-gradient(var(--muted-foreground),var(--muted-foreground))]";

/**
 * Only the moving highlight band, transparent elsewhere. Laid over text drawn
 * in pieces (a letter cascade), so one band sweeps the whole phrase instead
 * of every piece carrying, and flashing, its own gradient.
 */
export const TEXT_SHIMMER_HIGHLIGHT_CLASS_NAME =
  "beui-text-shimmer inline-block [contain:layout_paint] will-change-[background-position] bg-[length:250%_100%] bg-clip-text text-transparent [background-repeat:no-repeat] [background-image:linear-gradient(110deg,transparent_calc(50%_-_var(--shimmer-spread,24px)),var(--foreground)_50%,transparent_calc(50%_+_var(--shimmer-spread,24px)))]";

/** `spreadPx`: half-width of the highlight band; default 24px, or about 2px per character. */
export function textShimmerStyle(duration: number, spreadPx?: number): CSSProperties {
  return {
    animation: `beui-text-shimmer ${duration}s linear infinite`,
    ...(spreadPx === undefined ? {} : { "--shimmer-spread": `${Math.max(8, Math.round(spreadPx))}px` }),
  } as CSSProperties;
}
