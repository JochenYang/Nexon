import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/**
 * The window paints one colour before the page's first frame. It must be the page's own theme, not
 * the system's: following the system made a light theme flash dark at every start on a dark system.
 */
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const paint = require("../desktop/window-paint.js") as {
  PRESET_BACKGROUNDS: Record<string, { light: string; dark: string }>;
  preStartBackground: (saved: unknown, systemDark: unknown) => string;
};
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

/** The `--background` one selector block declares in the page's stylesheet. */
function backgroundOf(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`) >= 0 ? css.indexOf(`${selector} {`) : css.indexOf(`${selector}{`);
  assert.ok(start >= 0, `index.css declares ${selector}`);
  const block = css.slice(start, css.indexOf("}", start));
  const value = block.match(/--background:\s*(#[0-9a-f]{6})/i)?.[1];
  assert.ok(value, `${selector} declares a --background colour`);
  return value.toLowerCase();
}

test("window paint: the saved theme decides, the system only when the theme follows it", () => {
  assert.equal(paint.preStartBackground({ web_theme: "light" }, true), paint.PRESET_BACKGROUNDS.warm.light,
    "a saved light theme is light even on a dark system");
  assert.equal(paint.preStartBackground({ web_theme: "dark" }, false), paint.PRESET_BACKGROUNDS.warm.dark,
    "a saved dark theme is dark even on a light system");
  for (const saved of [{}, { web_theme: "system" }, { web_theme: "turbo" }, null, "not-an-object"]) {
    assert.equal(paint.preStartBackground(saved, true), paint.PRESET_BACKGROUNDS.warm.dark, `${JSON.stringify(saved)} on a dark system`);
    assert.equal(paint.preStartBackground(saved, false), paint.PRESET_BACKGROUNDS.warm.light, `${JSON.stringify(saved)} on a light system`);
  }
  assert.equal(paint.preStartBackground({ web_theme: "light", theme_preset: "frost" }, true), paint.PRESET_BACKGROUNDS.frost.light,
    "the palette's own light paper is painted, not the default one");
  assert.equal(paint.preStartBackground({ web_theme: "dark", theme_preset: "dusk" }, false), paint.PRESET_BACKGROUNDS.dusk.dark);
  assert.equal(paint.preStartBackground({ web_theme: "light", theme_preset: "no-such-palette" }, false), paint.PRESET_BACKGROUNDS.warm.light,
    "an unknown palette cannot name a colour of its own");
});

test("window paint: every painted colour is the page's own --background token", () => {
  const css = read("desktop/renderer/src/index.css");
  const expected: Record<string, [string, string]> = {
    warm: [backgroundOf(css, ":root"), backgroundOf(css, ".dark")],
    frost: [backgroundOf(css, 'html[data-theme="frost"]'), backgroundOf(css, 'html.dark[data-theme="frost"]')],
    moss: [backgroundOf(css, 'html[data-theme="moss"]'), backgroundOf(css, 'html.dark[data-theme="moss"]')],
    dusk: [backgroundOf(css, 'html[data-theme="dusk"]'), backgroundOf(css, 'html.dark[data-theme="dusk"]')],
  };
  for (const [preset, [light, dark]] of Object.entries(expected)) {
    assert.equal(paint.PRESET_BACKGROUNDS[preset].light.toLowerCase(), light, `${preset} light equals --background`);
    assert.equal(paint.PRESET_BACKGROUNDS[preset].dark.toLowerCase(), dark, `${preset} dark equals --background`);
  }
  assert.deepEqual(Object.keys(paint.PRESET_BACKGROUNDS).sort(), Object.keys(expected).sort(), "every palette the page has is known here");
});

test("window paint: both windows that open before the page use it, none reads the system alone", () => {
  const main = read("desktop/app-main.js");
  const uses = main.match(/backgroundColor: preStartBackground\(readSavedSettings\(\), nativeTheme\?\.shouldUseDarkColors\)/g) ?? [];
  assert.equal(uses.length, 2, "the main window and the quick window both paint the saved theme");
  assert.ok(!/backgroundColor: nativeTheme\?\.shouldUseDarkColors/.test(main), "no window falls back to the system mode alone");
});

test("update ready: a surface already showing the ready state replaces the top toast", () => {
  const app = read("desktop/renderer/src/App.tsx");
  const dialog = read("desktop/renderer/src/components/update-check-modal.tsx");
  const updates = read("desktop/renderer/src/settings/pages/general.tsx");
  const surface = read("desktop/renderer/src/lib/update-surface.ts");

  const ready = app.slice(app.indexOf('case "update-ready":'), app.indexOf('default:', app.indexOf('case "update-ready":')));
  assert.match(ready, /if \(!document\.hidden && updateSurfaceVisible\(\)\) return;/, "no toast while a visible surface shows the same news");
  // The suppression must not re-arm the toast for a version already reported: the version is
  // recorded before this return, so a reload of the same event still finds it there.
  assert.ok(ready.indexOf("updateNotifiedRef.current = version") < ready.indexOf("if (!document.hidden && updateSurfaceVisible()) return;"),
    "the version is recorded before the toast is skipped");
  // A window in the tray is not showing those surfaces; it still owes the notification and the
  // toast it will show when restored.
  assert.ok(ready.indexOf("if (!document.hidden && updateSurfaceVisible()) return;") < ready.indexOf("document.hidden && notifyRef.current"),
    "the hidden-window notification still runs");

  // Each surface claims and releases itself, so closing one never leaves the toast suppressed and
  // two open at once cannot release each other's claim.
  assert.match(surface, /visible \+= 1/, "a surface claims");
  assert.match(surface, /visible = Math\.max\(0, visible - 1\)/, "a surface releases, never below zero");
  assert.match(dialog, /showUpdateSurface\(\)/, "the check dialog claims while open");
  assert.match(dialog, /hideUpdateSurface\(\)/, "the check dialog releases on close");
  assert.match(updates, /showUpdateSurface\(\)/, "the updates page claims while mounted");
  assert.match(updates, /hideUpdateSurface\(\)/, "the updates page releases when it unmounts");
  // Both calls sit in one effect, with the claim beside the subscription and the release in that
  // effect's cleanup: claiming during render would run twice under StrictMode, and a claim whose
  // release lives elsewhere leaks and suppresses the toast forever.
  for (const [name, source] of [["dialog", dialog], ["page", updates]] as const) {
    const claim = source.indexOf("showUpdateSurface();");
    const release = source.indexOf("hideUpdateSurface();");
    assert.ok(claim > 0 && release > claim, `${name} claims, then releases`);
    const effectStart = source.lastIndexOf("useEffect(", claim);
    assert.ok(effectStart >= 0, `${name} claims inside an effect`);
    assert.ok(!source.slice(effectStart, claim).includes("}, ["), `${name} claims before its effect returns`);
    assert.ok(!source.slice(claim, release).includes("}, ["), `${name} releases in the same effect`);
    assert.match(source.slice(release, release + 200), /hideUpdateSurface\(\);[\s\S]*?return \(\) => \{|hideUpdateSurface\(\);[\s\S]*?\};/,
      `${name} releases in a cleanup`);
  }
});
