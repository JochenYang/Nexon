/**
 * How a streaming reply is shown. A model does not write at an even pace — a gateway hands over a
 * burst of pieces at once — and drawing each burst as it lands makes the reply appear in blocks.
 * What has arrived is shown a little at a time instead, at a pace that keeps up with what is
 * waiting, so the text grows steadily and the tail keeps filling in after the last piece arrived.
 *
 * It is kept apart from the page so that the pacing can be checked on its own.
 */

/** How quickly what is waiting is shown: the time in which about two thirds of it appears. */
export const REVEAL_MS = 120;
/** How far behind the arrived text the shown text may trail; more than this is caught up at once. */
export const REVEAL_BACKLOG = 240;
/** The longest a frame is taken to be: a slow frame must not empty what is waiting in one go. */
export const REVEAL_FRAME_MS = 34;
/** A display that redraws faster than this is not given a frame it would change little in. */
export const REVEAL_MIN_INTERVAL_MS = 12;

export interface Reveal {
  /** How many characters are shown. */
  shown: number;
  /** When the last piece was shown, on the frame clock; -1 before the first frame of a change. */
  last: number;
}

export const startReveal = (shown: number): Reveal => ({ shown, last: -1 });

/**
 * The reveal as it stands after a frame at `now`.
 *
 * The first frame after a change only starts the clock: a clock that starts at zero and is only
 * set once something has been shown measures every frame as "no time at all", and a reply shorter
 * than the backlog would then never be shown at all.
 */
export function nextReveal(state: Reveal, total: number, now: number): Reveal {
  const waiting = total - state.shown;
  if (waiting <= 0) return { shown: total, last: state.last };
  if (state.last < 0) return { shown: state.shown, last: now };
  const elapsed = now - state.last;
  // Showing a reply means parsing its Markdown again, so a display that redraws far faster than
  // the text arrives is not given every frame while little is waiting.
  if (elapsed < REVEAL_MIN_INTERVAL_MS && waiting < REVEAL_BACKLOG) return state;
  // A long way behind is caught up at once, so the reply never trails by more than the cap; what
  // is left is spread over the frames that follow.
  const caughtUp = state.shown + Math.max(0, waiting - REVEAL_BACKLOG);
  const step = Math.max(1, Math.ceil((total - caughtUp) * (Math.min(elapsed, REVEAL_FRAME_MS) / REVEAL_MS)));
  return { shown: Math.min(total, caughtUp + step), last: now };
}
