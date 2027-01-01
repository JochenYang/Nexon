/**
 * Circle reveal with a feathered edge ("circle-blur" as one consistent effect):
 * inside the growing circle the snapshot is 100% crisp — the new theme's own colours and UI
 * replacing the old theme — and only the circle's rim carries a soft 36px blur feather.
 * Applying `filter: blur(...)` to the whole snapshot blurs the inside of the circle too, which
 * reads as a blurry haze expanding instead of a theme-colour circle switching the page.
 *
 * The reveal radius is an `@property`-registered `<length>` animated in CSS and re-read every
 * frame by `mask-image` (mask-image itself cannot be keyframed directly).
 */

export type ThemeRevealStart =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right"
  | "center";

export const THEME_REVEAL_ORIGIN: Record<ThemeRevealStart, string> = {
  "top-left": "0% 0%",
  "top-right": "100% 0%",
  "bottom-left": "0% 100%",
  "bottom-right": "100% 100%",
  center: "50% 50%",
};

export const THEME_VT_CSS_ID = "nexon-theme-vt";
export const THEME_VT_DURATION_MS = 650;
export const THEME_VT_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
/** Width of the soft blurred rim outside the crisp circle, in px. */
export const THEME_VT_FEATHER_PX = 36;

export const THEME_VT_CSS = `
@property --nexon-vt-radius {
  syntax: "<length>";
  inherits: false;
  initial-value: 0px;
}
html[data-theme-vt="circle-blur"]::view-transition-old(root) {
  animation: none;
  mix-blend-mode: normal;
}
html[data-theme-vt="circle-blur"]::view-transition-new(root) {
  mix-blend-mode: normal;
  /* Inside the radius: opaque, fully sharp new theme. Outside to +36px: soft blur rim. */
  mask-image: radial-gradient(
    circle at var(--theme-vt-origin, 100% 0%),
    #000 var(--nexon-vt-radius, 0px),
    transparent calc(var(--nexon-vt-radius, 0px) + ${THEME_VT_FEATHER_PX}px)
  );
  -webkit-mask-image: radial-gradient(
    circle at var(--theme-vt-origin, 100% 0%),
    #000 var(--nexon-vt-radius, 0px),
    transparent calc(var(--nexon-vt-radius, 0px) + ${THEME_VT_FEATHER_PX}px)
  );
  animation: nexon-circle-blur-reveal ${THEME_VT_DURATION_MS}ms ${THEME_VT_EASE} both;
}
@keyframes nexon-circle-blur-reveal {
  from { --nexon-vt-radius: 0px; }
  to   { --nexon-vt-radius: 160vmax; }
}
/* Suppress CSS colour transitions while a theme switch or view transition runs, so elements
   never lag behind their own text colour. */
html.theme-switching,
html.theme-switching *,
html.theme-switching *::before,
html.theme-switching *::after {
  transition: none !important;
}
`;

export function ensureThemeVtStyle(doc: Document = document): void {
  if (doc.getElementById(THEME_VT_CSS_ID)) return;
  const style = doc.createElement("style");
  style.id = THEME_VT_CSS_ID;
  style.textContent = THEME_VT_CSS;
  (doc.head ?? doc.documentElement).appendChild(style);
}

/**
 * Writes light/dark (and color-scheme) onto <html> immediately.
 */
export function writeDocumentDark(dark: boolean, doc: Document = document): void {
  doc.documentElement.classList.toggle("dark", dark);
  doc.documentElement.style.colorScheme = dark ? "dark" : "light";
}

/**
 * Writes a palette preset (warm paper = no attribute, frost/moss/dusk) onto <html> immediately.
 */
export function writeDocumentPreset(preset: string | undefined, doc: Document = document): void {
  if (preset && preset !== "warm" && ["frost", "moss", "dusk"].includes(preset)) {
    doc.documentElement.dataset.theme = preset;
  } else {
    delete doc.documentElement.dataset.theme;
  }
}

export function resolveThemeIsDark(theme: string | undefined, systemPrefersDark: boolean): boolean {
  return theme === "dark" || ((theme === undefined || theme === "system") && systemPrefersDark);
}

type ViewTransitionHandle = {
  finished: Promise<void>;
  ready?: Promise<void>;
  skipTransition?: () => void;
};

type ViewTransitionDocument = Document & {
  startViewTransition?: (callback: () => void | Promise<void>) => ViewTransitionHandle;
};

let activeTransition: ViewTransitionHandle | null = null;
/**
 * Incremented every time a new top-level reveal starts. A transition whose callback has not run
 * yet when a newer one starts checks this inside its callback: a superseded transition's queued
 * update callback STILL runs under CSS View Transitions Level 1, so without the generation check
 * it would write stale colours into the new transition's snapshot.
 */
let revealGeneration = 0;
/**
 * True while a transition's update callback runs synchronously (including React layout effects
 * flushed inside it). Nested calls fold into the active reveal without skipping it.
 */
let inRevealCallback = false;

export interface ThemeRevealHandle {
  /** Resolves true once `apply` has committed on the DOM/React state, false if superseded or failed. */
  committed: Promise<boolean>;
  /** Resolves when the whole visual reveal animation ends (or is skipped). */
  finished: Promise<void>;
}

/**
 * Runs `apply` inside the corner circle reveal with a feathered blur rim from `start` (top-right
 * corner by default, next to the theme picker). Reduced motion or no View Transition API falls
 * back to a synchronous switch with colour transitions briefly suppressed.
 */
export function runThemeReveal(
  apply: () => void,
  options: { start?: ThemeRevealStart; reduceMotion?: boolean; doc?: Document } = {},
): ThemeRevealHandle {
  const doc = options.doc ?? document;
  const root = doc.documentElement;
  const start = options.start ?? "top-right";
  ensureThemeVtStyle(doc);

  // Nested call from inside an already-running reveal's callback: fold into that reveal, never
  // start a second transition and never skipTransition the active one.
  if (inRevealCallback) {
    apply();
    return { committed: Promise.resolve(true), finished: Promise.resolve() };
  }

  const applySync = (): void => {
    root.classList.add("theme-switching");
    try {
      apply();
      void root.getBoundingClientRect();
    } finally {
      root.classList.remove("theme-switching");
    }
  };

  const startVt = (doc as ViewTransitionDocument).startViewTransition;
  if (options.reduceMotion || typeof startVt !== "function") {
    // Every top-level switch invalidates an older not-yet-executed callback and clears its flags
    // (ownership check in cleanDomMarkers would skip clearing once activeTransition is nulled).
    revealGeneration += 1;
    activeTransition?.skipTransition?.();
    activeTransition = null;
    delete root.dataset.themeVt;
    root.style.removeProperty("--theme-vt-origin");
    applySync();
    return { committed: Promise.resolve(true), finished: Promise.resolve() };
  }

  // A newer click supersedes the unfinished previous one; its queued callback will see a stale
  // generation and decline to write anything.
  revealGeneration += 1;
  const generation = revealGeneration;
  activeTransition?.skipTransition?.();
  activeTransition = null;
  root.classList.add("theme-switching");
  root.style.setProperty("--theme-vt-origin", THEME_REVEAL_ORIGIN[start]);
  root.dataset.themeVt = "circle-blur";

  let transition: ViewTransitionHandle | null = null;
  let resolveCommitted!: (value: boolean) => void;
  const committed = new Promise<boolean>((r) => { resolveCommitted = r; });
  let committedSettled = false;
  const settleCommitted = (value: boolean) => {
    if (committedSettled) return;
    committedSettled = true;
    resolveCommitted(value);
  };

  const cleanDomMarkers = (): void => {
    if (transition && activeTransition !== transition) return;
    activeTransition = null;
    delete root.dataset.themeVt;
    root.style.removeProperty("--theme-vt-origin");
    root.classList.remove("theme-switching");
  };
  const clear = (): void => {
    cleanDomMarkers();
    settleCommitted(false);
  };

  try {
    transition = startVt.call(doc, () => {
      if (generation !== revealGeneration) {
        // Superseded before our update callback ever ran: do NOT write stale state.
        settleCommitted(false);
        return;
      }
      inRevealCallback = true;
      try {
        apply();
        settleCommitted(true);
      } catch (error) {
        settleCommitted(false);
        throw error;
      } finally {
        inRevealCallback = false;
      }
    });
    activeTransition = transition;
  } catch {
    // Synchronous throw from startViewTransition: clean up DOM flags BEFORE running the sync
    // fallback so `committed` reflects the fallback outcome (true), not the pre-clean false.
    cleanDomMarkers();
    applySync();
    settleCommitted(true);
    return { committed, finished: Promise.resolve() };
  }
  void transition.finished.then(clear, clear);
  return { committed, finished: transition.finished.then(() => undefined, () => undefined) };
}
