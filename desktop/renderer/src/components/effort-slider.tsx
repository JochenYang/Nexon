"use client";

/**
 * The reasoning effort as one track: a capsule that fills as far as the chosen level, a field of
 * small squares shimmering inside it, and a knob on the front edge. Dragging the track, tapping a
 * place on it, or the arrow keys move from one level to the next. The leftmost stop can be "off",
 * the choice that asks the model not to reason at all.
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
export const EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** Dimmed is every level once chosen stops being the default: an empty choice rests on medium. */
const RESTING_LEVEL: EffortLevel = "medium";

/** The square's side and the distance between squares, in pixels. */
const CELL = 2;
const PITCH = 5;
/** The track's height and the width of its border, in pixels; the track's own height is set from it. */
const TRACK = 26;
const EDGE = 1;
/**
 * The knob's diameter: the track's height inside its border. So the knob fills the track from its
 * top line to its bottom line and reads as the fill's own rounded end. Until 2026-12-13 it was two
 * pixels short and drawn with an edge, which left a gap above and below it and cut the track in
 * two wherever the level was not the highest.
 */
const KNOB = TRACK - 2 * EDGE;
/**
 * How far past an end of the track the knob may travel, as a fraction of the track's travel. The
 * spring passes its stop a little; more than this would carry the knob past the padding of the
 * panel it sits in, where the panel's edge cuts it off.
 */
const OVERSHOOT = 0.03;
/** The spring: its stiffness, and the damping that leaves one small pass beyond the stop. */
const STIFFNESS = 620;
const DAMPING = 36;
/**
 * Where, along the track, a passed stop stops taking the ahead colour. Nearer the start the fill
 * is still pale — the lightest ink on paper, grey light ink on the dark theme — and a dot of the
 * reverse colour would show less there than the ahead colour does, a little stronger.
 */
const TICK_NEAR = 0.25;
/**
 * Where, along the track, a passed stop on the dark theme takes the dark dot: by here the fill has
 * turned from grey light ink towards the highlighter, which a dark dot shows on and a light one
 * does not.
 */
const TICK_FAR = 0.5;
/** How much the stop under the pointer grows: a 3px dot becomes one of about 7px. */
const TICK_HOVER_SCALE = 2.2;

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

export function EffortSlider({ value, onChange, label, levels = EFFORT_LEVELS, dimmed = false, active = true, valueLabel }: {
  value: EffortLevel | null;
  onChange: (level: EffortLevel) => void;
  /** The track's accessible name. */
  label: string;
  /** What the chosen stop says, in the reader's language; defaults to the level's own name. */
  valueLabel?: string;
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
  const resting = stops.includes(RESTING_LEVEL) ? RESTING_LEVEL : stops[0];
  const trackRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const targetRef = useRef(0);
  // The level the track shows. It follows a choice at once, so a tap moves the knob on the next
  // frame instead of after the service has answered; the level it is given replaces it when that
  // changes. `null` is no choice yet: the knob rests on the middle stop and the track is dimmed.
  // A level the track does not offer is shown only while it stands; after an actual change, the
  // knob rests and the caller names what is happening.
  const [shown, setShown] = useState<EffortLevel | null>(value);
  const shownRef = useRef<EffortLevel | null>(value);
  const stopsKey = stops.join(" ");
  useEffect(() => {
    shownRef.current = value;
    setShown(value);
  }, [value, stopsKey]);
  const stale = value !== null && !stops.includes(value);
  // Where the knob is on a track of this many stops; a track of one stop keeps it at its start.
  const placeOf = (level: EffortLevel | null): number => {
    const current = level && stops.includes(level) && !stale ? level : resting;
    const at = stops.indexOf(current);
    return stops.length === 1 ? 0 : at / (stops.length - 1);
  };
  targetRef.current = placeOf(shown);
  /** Puts the knob and the field at the chosen level without animation; set while the track is drawn. */
  const placeNow = useRef<() => void>(() => {});
  // The stop under the pointer, so the level a click would select is seen before the click. It
  // grows that one stop and nothing else: the colour of a stop says whether the level has been
  // passed, and a pointer that recoloured one would read as the level having changed.
  const [hovered, setHovered] = useState<number | null>(null);
  useEffect(() => {
    if (hovered !== null && hovered >= stops.length) setHovered(null);
  }, [stops.length, hovered]);
  /** The level a pointer at this place on the page would choose. */
  const levelAt = (clientX: number): number => {
    const track = trackRef.current;
    if (!track) return 0;
    const box = track.getBoundingClientRect();
    const across = (clientX - box.left - KNOB / 2) / Math.max(1, box.width - KNOB);
    return Math.round(Math.max(0, Math.min(1, across)) * (stops.length - 1));
  };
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

    // Where the knob is, and how fast it is moving: an under-damped spring, so the knob passes its
    // stop a little and settles back. The loop keeps its own state, so a new level moves from where
    // the knob is.
    let position = targetRef.current;
    let velocity = 0;
    let seconds = 0;
    let previous = performance.now();
    let frame = 0;
    const place = () => {
      // The fill stops at the track's ends; the knob itself may pass them for a moment, and only
      // as far as the panel it sits in has room for.
      const within = Math.min(1, Math.max(0, position));
      const knob = Math.min(1 + OVERSHOOT, Math.max(-OVERSHOOT, position));
      track.style.setProperty("--effort-x", within.toFixed(4));
      track.style.setProperty("--effort-knob", knob.toFixed(4));
      track.style.setProperty("--effort-glow", String(Math.min(1, Math.abs(velocity) * 9 + position * 0.35)));
    };
    const tick = (now: number) => {
      const step = Math.min(0.032, Math.max(0, (now - previous) / 1000));
      previous = now;
      const acceleration = STIFFNESS * (targetRef.current - position) - DAMPING * velocity;
      velocity += acceleration * step;
      position += velocity * step;
      // Settled: land exactly on the stop, so no fraction of a pixel is left beyond the track.
      if (Math.abs(targetRef.current - position) < 0.0005 && Math.abs(velocity) < 0.01) {
        position = targetRef.current;
        velocity = 0;
      }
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
  }, [shown, active, reduced, levels]);

  /** Chooses a level: the track shows it at once, and a level it already shows is not a change. */
  const choose = (next: EffortLevel) => {
    if (next === shownRef.current && !stale) return;
    shownRef.current = next;
    setShown(next);
    onChange(next);
  };
  const pickFrom = (clientX: number) => {
    choose(stops[levelAt(clientX)]);
  };
  const step = (direction: number) => {
    const current = shownRef.current && stops.includes(shownRef.current) && !stale ? shownRef.current : resting;
    const index = Math.max(0, Math.min(stops.length - 1, stops.indexOf(current) + direction));
    choose(stops[index]);
  };

  const index = shown ? stops.indexOf(shown) : -1;
  const atRest = shown === null || stale || index < 0;
  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={1}
      aria-valuemax={stops.length}
      aria-valuenow={atRest ? stops.indexOf(resting) + 1 : index + 1}
      aria-valuetext={valueLabel ?? shown ?? ""}
      data-testid="effort-slider"
      data-level={shown ?? ""}
      data-levels={stops.join(" ")}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        // A press starts a drag, and the knob is the mark during a drag: a stop left lit under a
        // pointer about to move away from it would name a level the person is leaving.
        setHovered(null);
        pickFrom(event.clientX);
      }}
      onPointerMove={(event) => { if (event.buttons === 1) pickFrom(event.clientX); else setHovered(levelAt(event.clientX)); }}
      onPointerLeave={() => { setHovered(null); }}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft" || event.key === "ArrowDown") { event.preventDefault(); step(-1); }
        else if (event.key === "ArrowRight" || event.key === "ArrowUp") { event.preventDefault(); step(1); }
        else if (event.key === "Home") { event.preventDefault(); choose(stops[0]); }
        else if (event.key === "End") { event.preventDefault(); choose(stops[stops.length - 1]); }
      }}
      // The height is written rather than named in a class: the knob is sized from the same
      // number, and the two must not be able to disagree.
      style={{ height: TRACK }}
      className={cn(
        "relative w-full cursor-pointer touch-none rounded-full border border-border bg-muted select-none",
        // The theme's own colours, as design.md names them: ink that thickens to the right, with
        // paper-coloured squares; light ink ending in the highlighter on the dark theme.
        "[--effort-a:#9aa1ab] [--effort-b:#555d6a] [--effort-c:#23262d] [--effort-dot:#fbfaf5]",
        "dark:[--effort-a:rgba(245,242,232,0.20)] dark:[--effort-b:rgba(245,242,232,0.42)] dark:[--effort-c:rgba(255,226,74,0.80)] dark:[--effort-dot:#f5f2e8]",
        // --effort-x is the fill's place from 0 to 1 and --effort-knob the knob's own, which the
        // spring may carry a little past an end; every layer below is placed from one of them.
        "[--effort-x:0] [--effort-knob:0] [--effort-glow:0]",
        // The stops. A stop ahead of the knob is faint ink on the light track (light ink on the dark
        // track); one the knob has passed is the colour that shows on the fill where it stands, on
        // paper the reverse of the ink and on the dark theme the reverse of the light fill. Both
        // fills start pale, so a passed stop nearest the knob's start takes the ahead colour, a
        // little stronger: on pale nothing lighter shows. The strength is what a pointer on the
        // track changes, and only for the stop under it.
        "[--effort-tick:#23262d] [--effort-tick-at:0.34] [--effort-tick-on:#fbfaf5] [--effort-tick-on-far:#fbfaf5]"
          + " [--effort-tick-on-at:0.55] [--effort-tick-on-hover:0.92] [--effort-tick-on-far-at:0.55] [--effort-tick-on-far-hover:0.92]",
        "dark:[--effort-tick:#f5f2e8] dark:[--effort-tick-at:0.30] dark:[--effort-tick-on:#f5f2e8] dark:[--effort-tick-on-far:#1d2025]"
          + " dark:[--effort-tick-on-at:0.55] dark:[--effort-tick-on-hover:0.92] dark:[--effort-tick-on-far-at:0.8] dark:[--effort-tick-on-far-hover:1]",
        // The knob's face takes the colour that stands out on this theme's track: the track is pale
        // on paper and dark on the dark theme, so the face is ink there and light ink here. It has
        // no edge of its own: the ring around it is the track's colour (see the knob below).
        "[--effort-knob-face:#23262d] dark:[--effort-knob-face:#f5f2e8]",
      )}
    >
      {/* The fill, cut off at the knob's front edge. */}
      <span
        aria-hidden="true"
        className={cn(
          "absolute inset-0 rounded-full bg-[linear-gradient(90deg,var(--effort-a),var(--effort-b)_55%,var(--effort-c))] [clip-path:inset(0_calc((1-var(--effort-x))*100%)_0_0)]",
          dimmed && "opacity-60",
        )}
      />
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className={cn("absolute inset-0 h-full w-full rounded-full", dimmed && "opacity-60")}
      />
      {/* A stop for each level, so the steps can be counted without reading the label: a small
          solid dot, faint at rest. The stop under the pointer grows and takes its colour whole; the
          others keep their rest look, because a stop's colour says whether its level has been
          passed and only its size says where the pointer is. It is scaled rather than sized so it
          grows about its own centre, and the transition names the scale alone so a level change —
          a colour swap on the stops — stays instant. Until 2026-12-13 the stops carried colour
          classes this theme does not define (`ink-500`, `highlighter-400`, `night-ink-soft`), so
          they were drawn as nothing at all, and with no level chosen the whole track was dimmed
          with them. The fill, the field, the glow and the knob are dimmed now and the stops are
          not: they are the scale, not the choice. */}
      {stops.map((level, at) => {
        const across = stops.length === 1 ? 0 : at / (stops.length - 1);
        // With no level chosen the track only shows where "medium" is, faintly: nothing is passed.
        const passed = !atRest && at <= index;
        // A passed stop's colour by where it stands (see the variables on the track): the reverse
        // of the fill from TICK_NEAR on, and dark instead of light on the dark theme past TICK_FAR.
        const colour = !passed || across <= TICK_NEAR ? "var(--effort-tick)" : across > TICK_FAR ? "var(--effort-tick-on-far)" : "var(--effort-tick-on)";
        const rest = !passed || across <= TICK_NEAR
          ? passed ? "var(--effort-tick-on-at)" : "var(--effort-tick-at)"
          : across > TICK_FAR ? "var(--effort-tick-on-far-at)" : "var(--effort-tick-on-at)";
        const strength = !passed || across <= TICK_FAR ? "var(--effort-tick-on-hover)" : "var(--effort-tick-on-far-hover)";
        const underPointer = hovered === at;
        return (
          <span
            key={level}
            aria-hidden="true"
            data-testid={`effort-tick-${level}`}
            data-on={passed ? "1" : "0"}
            data-hover={underPointer ? "1" : "0"}
            className={cn(
              "pointer-events-none absolute top-1/2 size-[3px] -ml-[1.5px] -mt-[1.5px] rounded-full",
              "transition-transform duration-[120ms] ease-[cubic-bezier(0.2,0,0.2,1)] motion-reduce:transition-none",
            )}
            style={{
              left: `calc(${KNOB / 2}px + ${across} * (100% - ${KNOB}px))`,
              // Written as a number rather than as a class: a class name built from a constant is
              // not one the stylesheet knows to make.
              scale: underPointer ? String(TICK_HOVER_SCALE) : "1",
              background: `color-mix(in srgb, ${colour} calc(${underPointer ? strength : rest} * 100%), transparent)`,
            }}
          />
        );
      })}
      {/* The highlighter glow on the front edge, brighter the further the fill has come. */}
      <span
        aria-hidden="true"
        className={cn(
          "absolute inset-y-[3px] -translate-x-1/2 rounded-full bg-[radial-gradient(closest-side,rgba(255,226,74,0.85),rgba(255,226,74,0))] opacity-[var(--effort-glow)]",
          dimmed && "[opacity:calc(var(--effort-glow)*0.6)]",
        )}
        style={{ width: KNOB, left: `calc(${KNOB / 2}px + var(--effort-knob) * (100% - ${KNOB}px))` }}
      />
      {/* The knob is as tall as the track inside its border, so it reads as the fill's own end and
          does not cut the track in two. Around its face sits a ring of the track's colour: on the
          fill's side it is the gap that makes the face a ball; on the empty side it is the track
          itself, so there is no outline drawn around it. A paper face was tried and could not be
          seen on the pale track, least of all with no level chosen; an ink edge was tried and read
          as a black outline. */}
      <span
        aria-hidden="true"
        data-testid="effort-knob"
        className={cn(
          "absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-(--muted) bg-(--effort-knob-face) shadow-elevation-low",
          dimmed && "opacity-60",
        )}
        // The size is written rather than named in a class: it is the track's own height less its
        // border, and the two must not be able to disagree.
        style={{ width: KNOB, height: KNOB, left: `calc(${KNOB / 2}px + var(--effort-knob) * (100% - ${KNOB}px))` }}
      />
    </div>
  );
}
