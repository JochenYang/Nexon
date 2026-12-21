import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

/**
 * The image panel is a real panel: it is listed in the launcher, it asks for a picture rather
 * than the folder, and a tool row's picture opens it. This reads the page's own source, the way
 * the settings search test does, because the panel is a component rather than a route.
 */

const PAGES = path.join(process.cwd(), "desktop", "renderer", "src");

test("the picture panel is listed in the launcher and asks for a picture", () => {
  const index = fs.readFileSync(path.join(PAGES, "panels", "index.tsx"), "utf8");
  assert.match(index, /\| "image"/, "the panel id includes image");
  assert.match(index, /\{ id: "image", label: "image", description: "imageDesc", icon: ImageIcon \}/,
    "the launcher lists it");
  assert.match(index, /panel === "image" \? <ImagePanel source=\{imageSource\} cwd=\{cwd\} \/>/, "the column draws it");

  const panel = fs.readFileSync(path.join(PAGES, "panels", "image-panel.tsx"), "utf8");
  assert.match(panel, /data-testid="panel-image"/);
  assert.match(panel, /api\.file\(cwd, source\.path\)/, "a path is read from the conversation's folder");
  assert.match(panel, /panelImageEmpty/, "an empty panel says how to open a picture in it");

  // Every language names the panel, or the launcher draws an empty row.
  const strings = fs.readFileSync(path.join(PAGES, "panels", "strings.ts"), "utf8");
  assert.equal((strings.match(/^\s+image: /gm) ?? []).length, 6, "six languages name the panel");
  assert.equal((strings.match(/^\s+imageDesc: /gm) ?? []).length, 6, "six languages describe it");
});

test("a tool row's picture opens the panel, and a read of a picture row offers a fallback", () => {
  const app = fs.readFileSync(path.join(PAGES, "App.tsx"), "utf8");
  // The picture context takes the path too, so the panel can re-read a file from the folder.
  assert.match(app, /const openPicture = useCallback\(\(src: string, alt: string, path\?: string\)/);
  assert.match(app, /openPanel\("image"\)/, "opening a picture opens that panel");
  const steps = fs.readFileSync(path.join(PAGES, "components", "thread-steps.tsx"), "utf8");
  assert.match(steps, /function ReadImageFallback\(/, "an old row can still fetch its picture by path");
  assert.match(steps, /data-testid="tool-image"/, "the tool row draws the picture");
});
