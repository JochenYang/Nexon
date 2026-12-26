// The taskbar button's dot: a small coloured circle Windows lays over the app's icon in the taskbar,
// the way a message app shows it has something unread. It says so whether the window is in front or
// behind others.
//
// Windows shows an overlay in a 16-point square whatever it is given, and scales a larger one down
// to it. So the dot is drawn at the size it is shown at, for a 1x and a 2x display, and both go into
// one image as its own representations. The drawing is pixel work with no Electron in it, so Node
// tests can check it. The colours are the page's semantic ones (design.md): orange for a pending
// approval, the error red for a failure, green for a reply.

const os = require("node:os");

/** In order of urgency: the first with a conversation in it wins the one dot the button can carry. */
const ATTENTION_KINDS = Object.freeze(["waiting", "error", "done"]);
/** RGB. */
const ATTENTION_COLORS = Object.freeze({
  waiting: Object.freeze([0xd4, 0x56, 0x0a]), // --pen-orange
  error: Object.freeze([0xe6, 0x33, 0x6d]),   // --pen-pink
  done: Object.freeze([0x0b, 0x8f, 0x47]),    // --pen-green
});
/** The page sends a sentence for the dot's description; nothing longer belongs there. */
const MAX_DETAIL_CHARS = 160;
const MAX_COUNT = 999;
/** The overlay is shown in a square of this many points, and the dot's radius within it. */
const OVERLAY_POINTS = 16;
const DOT_RADIUS = 3.5;
/** Each pixel is covered by this many samples to a side, so the edge of the dot is smooth. */
const SUPERSAMPLE = 4;
/** The first build of Windows 11: before it the taskbar puts an overlay somewhere else. */
const WINDOWS_11_BUILD = 22000;

/**
 * Which taskbar lays the overlay out. Windows 11 sets the whole 16-point overlay on the icon's
 * corner; Windows 10 anchors it inside the button's own icon, towards its bottom right.
 */
function overlayLayout(release) {
  const build = Number.parseInt(String(release ?? "").split(".")[2], 10);
  return Number.isInteger(build) && build >= WINDOWS_11_BUILD ? "windows-11" : "windows-10";
}

/** The size of a `scale`-fold overlay and where the dot's centre goes in it. */
function dotGeometry(scale, layout = "windows-11") {
  const centre = (layout === "windows-10" ? 11.25 : OVERLAY_POINTS / 2) * scale;
  return { size: OVERLAY_POINTS * scale, cx: centre, cy: centre, radius: DOT_RADIUS * scale };
}

/**
 * A see-through premultiplied BGRA bitmap of the overlay at `scale` (1 or 2), with the dot in it.
 * Null when the scale or the state is not one this can draw.
 */
function renderStatusDot(scale, kind, layout = "windows-11") {
  const fill = ATTENTION_COLORS[kind];
  if (!fill || (scale !== 1 && scale !== 2)) return null;
  const { size, cx, cy, radius } = dotGeometry(scale, layout);
  const out = Buffer.alloc(size * size * 4);
  const samples = SUPERSAMPLE * SUPERSAMPLE;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let covered = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const dx = x + (sx + 0.5) / SUPERSAMPLE - cx;
          const dy = y + (sy + 0.5) / SUPERSAMPLE - cy;
          if (dx * dx + dy * dy <= radius * radius) covered += 1;
        }
      }
      if (covered === 0) continue;
      const coverage = covered / samples;
      const at = (y * size + x) * 4;
      // Premultiplied, byte order B, G, R: the edge keeps the dot's colour and only thins out.
      out[at] = Math.round(fill[2] * coverage);
      out[at + 1] = Math.round(fill[1] * coverage);
      out[at + 2] = Math.round(fill[0] * coverage);
      out[at + 3] = Math.round(coverage * 255);
    }
  }
  return out;
}

function countOf(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_COUNT ? value : 0;
}

/**
 * What the page may ask the taskbar to show: how many conversations are in each state and one
 * sentence for the dot's description. Anything else, or a report with nothing to show, is "no dot".
 */
function normalizeAttention(value) {
  if (!value || typeof value !== "object") return null;
  const counts = value.counts && typeof value.counts === "object" ? value.counts : {};
  const report = {
    counts: {
      waiting: countOf(counts.waiting),
      error: countOf(counts.error),
      done: countOf(counts.done),
    },
  };
  const kind = ATTENTION_KINDS.find((name) => report.counts[name] > 0);
  if (!kind) return null;
  const detail = typeof value.detail === "string"
    // Controls, line separators and the marks that reorder or disguise text have no place in one
    // line a person reads under a pointer.
    ? value.detail.replace(/[\u0000-\u001f\u005b-\u005d\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\uFEFF]/g, " ")
      .replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL_CHARS)
    : "";
  return { kind, counts: report.counts, ...(detail ? { detail } : {}) };
}

function sameAttention(left, right) {
  if (!left || !right) return left === right;
  return left.kind === right.kind && left.detail === right.detail
    && ATTENTION_KINDS.every((name) => left.counts[name] === right.counts[name]);
}

/**
 * Keeps a window's taskbar button in step with what the page reports. A platform without the call, or
 * a moment without a window, is not an error: the report is remembered and the next one is compared
 * with it as usual.
 */
function createTaskbarBadge({ nativeImage, window: getWindow, platform = process.platform, release = os.release() }) {
  let shown = null;
  /** The dot changes only when a conversation ends or is opened, so one image per state is enough. */
  const images = new Map();

  function image(kind) {
    const cached = images.get(kind);
    if (cached) return cached;
    const layout = overlayLayout(release);
    // Both sizes go into one image, and the taskbar picks the one for the display's scale.
    const made = nativeImage.createEmpty();
    made.addRepresentation({ scaleFactor: 1, width: OVERLAY_POINTS, height: OVERLAY_POINTS, buffer: Buffer.from(renderStatusDot(1, kind, layout)) });
    made.addRepresentation({ scaleFactor: 2, width: OVERLAY_POINTS * 2, height: OVERLAY_POINTS * 2, buffer: Buffer.from(renderStatusDot(2, kind, layout)) });
    images.set(kind, made);
    return made;
  }

  function set(report) {
    const next = normalizeAttention(report);
    if (sameAttention(next, shown)) return false;
    shown = next;
    const win = getWindow();
    if (platform !== "win32" || !win || win.isDestroyed?.() || typeof win.setOverlayIcon !== "function") return true;
    // Both arguments every time: the call takes the icon and its description together, and one
    // given alone is an error in the main process — which, for clearing the dot, meant the dot
    // was never cleared.
    if (!next) {
      win.setOverlayIcon(null, "");
      return true;
    }
    win.setOverlayIcon(image(next.kind), next.detail || next.kind);
    return true;
  }

  return { set };
}

module.exports = {
  ATTENTION_KINDS,
  ATTENTION_COLORS,
  MAX_DETAIL_CHARS,
  OVERLAY_POINTS,
  DOT_RADIUS,
  overlayLayout,
  dotGeometry,
  renderStatusDot,
  normalizeAttention,
  sameAttention,
  createTaskbarBadge,
};
