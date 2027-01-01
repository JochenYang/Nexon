import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  runThemeReveal,
  THEME_REVEAL_ORIGIN,
  THEME_VT_CSS_ID,
  THEME_VT_DURATION_MS,
} from "../desktop/renderer/src/lib/theme-transition.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Minimal Document stub with just what runThemeReveal touches. */
function fakeDoc(hasVt: boolean) {
  const styles = new Map<string, { id: string; textContent: string }>();
  const classSet = new Set<string>();
  const dataset: Record<string, string> = {};
  const styleMap = new Map<string, string>();
  let layoutReads = 0;
  const doc = {
    head: { appendChild: (el: { id: string; textContent: string }) => styles.set(el.id, el) },
    createElement: () => ({ id: "", textContent: "" }),
    getElementById: (id: string) => styles.get(id) ?? null,
    documentElement: {
      dataset,
      style: { setProperty: (k: string, v: string) => styleMap.set(k, v), removeProperty: (k: string) => styleMap.delete(k) },
      classList: {
        add: (c: string) => classSet.add(c),
        remove: (c: string) => classSet.delete(c),
        toggle: (c: string, force?: boolean) => {
          const on = force ?? !classSet.has(c);
          if (on) classSet.add(c);
          else classSet.delete(c);
          return on;
        },
        contains: (c: string) => classSet.has(c),
      },
      getBoundingClientRect: () => { layoutReads += 1; return {}; },
    },
  } as unknown as Document;
  const d = doc as unknown as Document & { startViewTransition?: (cb: () => void) => { finished: Promise<void>; skipTransition: () => void } };
  let skipped = 0;
  const deferreds: Array<{ promise: Promise<void>; resolve: () => void }> = [];
  if (hasVt) {
    // Real startViewTransition invokes its callback asynchronously (after the old snapshot), and
    // `finished` stays pending for the duration of the animation.
    d.startViewTransition = (cb) => {
      queueMicrotask(() => { void cb(); });
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      deferreds.push({ promise, resolve });
      return {
        finished: promise,
        skipTransition: () => { skipped += 1; resolve(); },
      };
    };
  }
  return {
    doc: d, classSet, dataset: dataset as Record<string, string> & { skippedCount?: number }, styleMap, deferreds,
    get skipped() { return skipped; },
    get layoutReads() { return layoutReads; },
    styles,
  };
}

test("circle reveal with blurred rim: crisp inside the circle, soft feather on the edge, top-right origin", async () => {
  assert.equal(THEME_REVEAL_ORIGIN["top-right"], "100% 0%");
  assert.ok(THEME_VT_DURATION_MS >= 500 && THEME_VT_DURATION_MS <= 800);
  const ctx = fakeDoc(true);
  let called = false;
  runThemeReveal(() => { called = true; }, { doc: ctx.doc });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(called, true, "DOM mutation runs inside the transition callback");
  assert.equal(ctx.dataset.themeVt, "circle-blur");
  assert.equal(ctx.styleMap.get("--theme-vt-origin"), "100% 0%");
  assert.equal(ctx.classSet.has("theme-switching"), true, "colour transitions stay suppressed during the reveal");
  const vtCss = ctx.styles.get(THEME_VT_CSS_ID)?.textContent ?? "";
  assert.ok(vtCss.includes("@property --nexon-vt-radius"), "radius is a registered property so mask-image animates per frame");
  assert.ok(vtCss.includes("radial-gradient("), "mask drives a growing circle");
  assert.doesNotMatch(vtCss, /filter:\s*blur/, "never blur the whole snapshot — inside of the circle must stay sharp");
  assert.ok(vtCss.includes("transition: none !important"));
});

test("re-entrancy guard: a nested runThemeReveal inside the transition callback merges without skipping its parent", async () => {
  let starts = 0;
  const ctx = fakeDoc(false);
  const d = ctx.doc as unknown as { startViewTransition?: (cb: () => void | Promise<void>) => { finished: Promise<void>; skipTransition: () => void } };
  d.startViewTransition = (cb) => {
    starts += 1;
    const p = Promise.resolve().then(() => cb());
    return {
      finished: p.then(() => new Promise((r) => setTimeout(r, 20))),
      skipTransition: () => { ctx.skippedCount = (ctx.skippedCount ?? 0) + 1; },
    };
  };
  runThemeReveal(async () => {
    // Simulate React flushSync triggering useTheme's layout effect before the outer DOM write finishes.
    runThemeReveal(() => { ctx.dataset.nestedApplied = "yes"; }, { doc: ctx.doc });
  }, { doc: ctx.doc });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(starts, 1, "exactly one view transition was started");
  assert.equal(ctx.skippedCount ?? 0, 0, "the outer reveal was never skipped by a nested call");
  assert.equal(ctx.dataset.nestedApplied, "yes");
  assert.equal(ctx.dataset.themeVt, undefined);
});

test("theme reveal clears its guards when finished, and skips an in-flight reveal on a rapid second switch", async () => {
  const ctx = fakeDoc(true);
  runThemeReveal(() => {}, { doc: ctx.doc });
  await new Promise((r) => setTimeout(r, 0));
  runThemeReveal(() => {}, { doc: ctx.doc, start: "top-right" });
  assert.equal(ctx.skipped, 1, "the second switch skips the unfinished first one");
  ctx.deferreds.forEach((d) => d.resolve());
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.dataset.themeVt, undefined);
  assert.equal(ctx.classSet.has("theme-switching"), false);
});

test("reduced motion or missing View Transition API falls back to a synchronous switch with no leftover guard", () => {
  const ctx = fakeDoc(false);
  let applied = false;
  runThemeReveal(() => { applied = true; }, { doc: ctx.doc, reduceMotion: true });
  assert.equal(applied, true);
  assert.equal(ctx.dataset.themeVt, undefined);
  assert.equal(ctx.classSet.has("theme-switching"), false, "guard is removed synchronously (never waits on RAF)");
  assert.ok(ctx.layoutReads >= 1, "one forced layout read commits styles without transitions");
});

test("process colours and theme switch are wired into index.css, App and thread-steps", () => {
  const css = fs.readFileSync(path.join(ROOT, "desktop/renderer/src/index.css"), "utf8");
  const app = fs.readFileSync(path.join(ROOT, "desktop/renderer/src/App.tsx"), "utf8");
  const steps = fs.readFileSync(path.join(ROOT, "desktop/renderer/src/components/thread-steps.tsx"), "utf8");

  assert.equal((css.match(/--thread-process-fg:/g) ?? []).length, 2, "declared once in :root and once in .dark");
  assert.equal((css.match(/--thread-meta-fg:/g) ?? []).length, 2);
  assert.match(css, /\.thread-process \.beui-text-shimmer/);
  assert.match(app, /new ThemeCommitController\(\{[\s\S]*?runThemeReveal\(apply, \{ start: "top-right", reduceMotion \}\)/);
  assert.match(app, /return getThemeController\(\)\.set\(key, value\)/);
  assert.match(app, /useThemeSurface\(/);
  const selectSrc = fs.readFileSync(path.join(ROOT, "desktop/renderer/src/components/motion/select.tsx"), "utf8");
  assert.match(selectSrc, /instantCommit\?: boolean/);
  assert.match(selectSrc, /const present = open \|\| \(exiting && !ctx\.instant\)/);
  const generalSrc = fs.readFileSync(path.join(ROOT, "desktop/renderer/src/settings/pages/general.tsx"), "utf8");
  assert.match(generalSrc, /<Select instantCommit value=\{String\(settings\.web_theme/);
  assert.match(steps, /"group-summary"/);
  assert.match(steps, /className=\{cn\("min-w-0 max-w-\[min\(38rem,100%\)\] truncate font-medium"/);
  assert.match(steps, /data-testid="thought-text"[\s\S]*?text-thread-process/);
  assert.doesNotMatch(steps.match(/export const STEP_LINE = "[^"]+"/)?.[0] ?? "", /text-thread-process/, "STEP_LINE stays shared without recolouring 12px cards");
});

test("startViewTransition synchronous throw falls back to sync apply with committed=true and clean DOM flags", async () => {
  const ctx = fakeDoc(false);
  const d = ctx.doc as unknown as { startViewTransition?: (cb: () => void) => never };
  d.startViewTransition = () => { throw new Error("VT unavailable"); };
  let runs = 0;
  const handle = runThemeReveal(() => { runs += 1; }, { doc: ctx.doc });
  assert.equal(runs, 1);
  assert.equal(await handle.committed, true, "fallback success reports committed=true (not pre-set false)");
  assert.equal(ctx.dataset.themeVt, undefined);
  assert.equal(ctx.classSet.has("theme-switching"), false);
});

test("a synchronous reduced-motion switch supersedes a still-pending earlier reveal callback", async () => {
  const ctx = fakeDoc(true);
  let firstWrote = false;
  let secondWrote = false;
  runThemeReveal(() => { firstWrote = true; }, { doc: ctx.doc });
  runThemeReveal(() => { secondWrote = true; }, { doc: ctx.doc, reduceMotion: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(secondWrote, true, "reduced-motion switch applied synchronously");
  assert.equal(firstWrote, false, "stale first callback was invalidated by the generation bump");
});
