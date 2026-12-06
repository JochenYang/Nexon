"use client";

/**
 * The reasoning effort as one track: a capsule that fills as far as the chosen level, a field of
 * small squares shimmering inside it, and a knob on the front edge. Dragging the track, tapping a
 * place on it, or the arrow keys move from one level to the next.
 *
 * The colours are the theme's own, so the track follows the theme without a palette of its own: on
 * paper the fill is ink that thickens to the right and the squares are paper; on the dark theme the
 * fill is light ink ending in the highlighter yellow and the squares are light. Which one is shown
 * is read from the page, not from a setting, so it changes with the theme in the same frame.
 *
 * The squares are drawn on a canvas: a few hundred of them flicker, which is too many elements to
 * animate one by one. Each square's brightness comes from a fixed hash of its place, so the field
 * looks the same at every frame rate. It goes still, at the chosen level, for reduced motion.
 */

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

/** The levels, from the least to the most reasoning; a track offers the ones the model was said to have. */
export const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** The square's side and the distance between squares, in pixels. */
const CELL = 2;
const PITCH = 5;
/** The knob's diameter; it overhangs the fill by half of it at each end. */
const KNOB = 22;

/** A fixed number in [0, 1) for one place in the field. */
function seedOf(index: number): number {
  const value = Math.sin(index * 12.9898 + 78.233) * 43758.5453;
  return value - Math.floor(value);
}

interface Palette {
  /** The squares' colour, as the stylesheet names it. */
  dot: string;
  /** On the dark theme the squares add light; on paper they sit on the ink. */
  dark: boolean;
}

export function EffortSlider({ value, onChange, label, levels = EFFORT_LEVELS, dimmed = false, active = true }: {
  value: EffortLevel;
  onChange: (level: EffortLevel) => void;
  /** The track's accessible name. */
  label: string;
  /**
   * The levels the track offers, from the least to the most reasoning: the ones the model was said
   * to have, in the order they are named here. All of them when the model was not said to lack any.
   */
  levels?: readonly EffortLevel[];
  /** Shown while no level is chosen: the track then shows where "medium" is, faintly. */
  dimmed?: boolean;
  /** Whether the track is on screen. While it is not, nothing is drawn. */
  active?: boolean;
}) {
  const stops = levels.length > 0 ? levels : EFFORT_LEVELS;
  const trackRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const targetRef = useRef(0);
  // Where the knob is on a track of this many stops; a track of one stop keeps it at its start.
  const placeOf = (level: EffortLevel): number => {
    const at = stops.indexOf(level);
    return at < 0 || stops.length === 1 ? 0 : at / (stops.length - 1);
  };
  targetRef.current = placeOf(value);
  /** Puts the knob and the field at the chosen level without animation; set while the track is drawn. */
  const placeNow = useRef<() => void>(() => {});
  // Read from the system, and read again when the person changes the setting while the track is shown.
  const [reduced, setReduced] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(media.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    // A track that is not shown is not drawn: the panel above the input keeps its contents mounted
    // while closed, and a loop that runs for it would redraw an invisible canvas every frame.
    if (!active) return;
    const track = trackRef.current;
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!track || !canvas || !context) return;

    const palette = (): Palette => {
      const dark = document.documentElement.classList.contains("dark");
      return { dot: getComputedStyle(track).getPropertyValue("--effort-dot").trim(), dark };
    };
    let colours = palette();

    const size = () => {
      const box = track.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.round(box.width * ratio));
      canvas.height = Math.max(1, Math.round(box.height * ratio));
    };

    const draw = (position: number, seconds: number) => {
      const ratio = window.devicePixelRatio || 1;
      const width = canvas.width / ratio;
      const height = canvas.height / ratio;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      const columns = Math.floor((width - 2) / PITCH);
      const rows = Math.floor((height - 2) / PITCH);
      if (columns < 1 || rows < 1) return;
      const originX = (width - columns * PITCH) / 2 + 1;
      const originY = (height - rows * PITCH) / 2 + 1;
      const front = KNOB / 2 + position * (width - KNOB);
      context.fillStyle = colours.dot;
      context.globalCompositeOperation = colours.dark ? "lighter" : "source-over";
      for (let row = 0; row < rows; row += 1) {
        for (let column = 0; column < columns; column += 1) {
          const index = row * columns + column;
          const seed = seedOf(index);
          const across = column / (columns - 1);
          const wave = 0.5 + 0.5 * Math.sin(seconds * (0.9 + seed * 2.4) + index * 1.618);
          // Thicker toward the front of the fill, and thinner behind it.
          const density = 0.2 + 0.5 * across * (0.35 + 0.65 * position);
          if (seed > density + 0.2 * (wave - 0.5)) continue;
          const reached = originX + column * PITCH <= front;
          const alpha = (reached ? 0.6 : 0.16) * (0.45 + 0.55 * wave);
          if (alpha < 0.02) continue;
          context.globalAlpha = alpha;
          context.fillRect(originX + column * PITCH, originY + row * PITCH, CELL, CELL);
        }
      }
      context.globalAlpha = 1;
    };

    // Where the knob is, and how fast it is moving: a stiff, well-damped spring that settles in
    // about 150 ms. The loop keeps its own state, so a new level moves from where the knob is.
    let position = targetRef.current;
    let velocity = 0;
    let seconds = 0;
    let previous = performance.now();
    let frame = 0;
    const place = () => {
      track.style.setProperty("--effort-x", position.toFixed(4));
      track.style.setProperty("--effort-glow", String(Math.min(1, Math.abs(velocity) * 9 + position * 0.35)));
    };
    const tick = (now: number) => {
      const step = Math.min(0.032, Math.max(0, (now - previous) / 1000));
      previous = now;
      const acceleration = 420 * (targetRef.current - position) - 32 * velocity;
      velocity += acceleration * step;
      position += velocity * step;
      seconds += step;
      place();
      draw(position, seconds);
      frame = requestAnimationFrame(tick);
    };

    const still = () => {
      position = targetRef.current;
      velocity = 0;
      place();
      draw(position, 0);
    };
    placeNow.current = still;

    size();
    if (reduced) still();
    else frame = requestAnimationFrame(tick);

    // The theme and the track's width are read again when either changes.
    const theme = new MutationObserver(() => {
      colours = palette();
      if (reduced) still();
    });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    const sizing = new ResizeObserver(() => {
      size();
      if (reduced) still();
    });
    sizing.observe(track);
    return () => {
      cancelAnimationFrame(frame);
      theme.disconnect();
      sizing.disconnect();
      placeNow.current = () => {};
    };
  }, [active, reduced]);

  // Without animation there is no loop to carry the knob to a new level: it is placed there, also
  // when the stops themselves change and the level stays.
  useEffect(() => {
    if (active && reduced) placeNow.current();
  }, [value, active, reduced, levels]);

  const pickFrom = (clientX: number) => {
    const track = trackRef.current;
    if (!track) return;
    const box = track.getBoundingClientRect();
    const across = (clientX - box.left - KNOB / 2) / Math.max(1, box.width - KNOB);
    const index = Math.round(Math.max(0, Math.min(1, across)) * (stops.length - 1));
    onChange(stops[index]);
  };
  const step = (direction: number) => {
    const index = Math.max(0, Math.min(stops.length - 1, stops.indexOf(value) + direction));
    onChange(stops[index]);
  };

  const index = stops.indexOf(value);
  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={1}
      aria-valuemax={stops.length}
      aria-valuenow={index + 1}
      aria-valuetext={value}
      data-testid="effort-slider"
      data-level={value}
      data-levels={stops.join(" ")}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        pickFrom(event.clientX);
      }}
      onPointerMove={(event) => { if (event.buttons === 1) pickFrom(event.clientX); }}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft" || event.key === "ArrowDown") { event.preventDefault(); step(-1); }
        else if (event.key === "ArrowRight" || event.key === "ArrowUp") { event.preventDefault(); step(1); }
        else if (event.key === "Home") { event.preventDefault(); onChange(stops[0]); }
        else if (event.key === "End") { event.preventDefault(); onChange(stops[stops.length - 1]); }
      }}
      className={cn(
        "relative h-[26px] w-full cursor-pointer touch-none rounded-full border border-border bg-muted select-none",
        // The theme's own colours, as design.md names them: ink that thickens to the right, with
        // paper-coloured squares; light ink ending in the highlighter on the dark theme.
        "[--effort-a:#9aa1ab] [--effort-b:#555d6a] [--effort-c:#23262d] [--effort-dot:#fbfaf5]",
        "dark:[--effort-a:rgba(245,242,232,0.20)] dark:[--effort-b:rgba(245,242,232,0.42)] dark:[--effort-c:rgba(255,226,74,0.80)] dark:[--effort-dot:#f5f2e8]",
        // --effort-x is the knob's place from 0 to 1; every layer below is placed from it.
        "[--effort-x:0] [--effort-glow:0]",
        dimmed && "opacity-60",
      )}
    >
      {/* The fill, cut off at the knob's front edge. */}
      <span
        aria-hidden="true"
        className="absolute inset-0 rounded-full bg-[linear-gradient(90deg,var(--effort-a),var(--effort-b)_55%,var(--effort-c))] [clip-path:inset(0_calc((1-var(--effort-x))*100%)_0_0)]"
      />
      <canvas ref={canvasRef} aria-hidden="true" className="absolute inset-0 h-full w-full rounded-full" />
      {/* A stopper for each level, so the steps can be counted without reading the label. */}
      {stops.map((level, at) => {
        const across = stops.length === 1 ? 0 : at / (stops.length - 1);
        return (
          <span
            key={level}
            aria-hidden="true"
            className={cn(
              "absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-[1px]",
              at <= index ? "bg-highlighter-400" : "bg-ink-500/70 dark:bg-night-ink-soft/70",
            )}
            style={{ left: `calc(${KNOB / 2}px + ${across} * (100% - ${KNOB}px))` }}
          />
        );
      })}
      {/* The highlighter glow on the front edge, brighter the further the fill has come. */}
      <span
        aria-hidden="true"
        className="absolute inset-y-[3px] w-[22px] -translate-x-1/2 rounded-full bg-[radial-gradient(closest-side,rgba(255,226,74,0.85),rgba(255,226,74,0))] opacity-[var(--effort-glow)]"
        style={{ left: `calc(${KNOB / 2}px + var(--effort-x) * (100% - ${KNOB}px))` }}
      />
      <span
        aria-hidden="true"
        data-testid="effort-knob"
        className="absolute top-1/2 size-[22px] -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-ink-900 bg-paper-200 shadow-elevation-low dark:border-night-ink dark:bg-night-800"
        style={{ left: `calc(${KNOB / 2}px + var(--effort-x) * (100% - ${KNOB}px))` }}
      />
    </div>
  );
}
