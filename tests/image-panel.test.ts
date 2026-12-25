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
  assert.match(index, /panel === "image" \? <ImagePanel key=\{sessionId \?\? "no-session"\} source=\{imageSource\} images=\{imageHistory\} cwd=\{cwd\} \/>/, "the column draws it");

  const panel = fs.readFileSync(path.join(PAGES, "panels", "image-panel.tsx"), "utf8");
  assert.match(panel, /data-testid="panel-image"/);
  assert.match(panel, /api\.file\(cwd, item\.path\)/, "a path is read from the conversation's folder");
  assert.match(panel, /panelImageEmpty/, "an empty panel says how to open a picture in it");
  assert.match(panel, /data-testid="image-panel-gallery"/, "the panel draws the conversation's pictures as a gallery");
  assert.match(panel, /data-testid="image-tile"/, "each picture is a tile");
  assert.match(panel, /setLightboxId\(item\.id\)/, "pressing a tile opens the centred lightbox");
  assert.match(panel, /data-testid="image-lightbox"/, "the lightbox is centred over the page");
  assert.match(panel, /data-testid="image-lightbox-prev"/, "and steps through the pictures");
  assert.match(panel, /data-testid="image-lightbox-next"/, "and steps forward");
  assert.match(panel, /hover:bg-muted/, "the lightbox arrows keep an opaque hover surface over a dark picture in both themes");
  assert.doesNotMatch(panel, /openFileWithOpener|openImageSystem/, "pressing a picture never hands it to a system application");

  // Every language names the panel, or the launcher draws an empty row.
  const strings = fs.readFileSync(path.join(PAGES, "panels", "strings.ts"), "utf8");
  const stringsCount = (key: string) => (strings.match(new RegExp(`^\\s+${key}: `, "gm")) ?? []).length;
  for (const key of [
    "image", "imageDesc", "panelImageHistory", "panelImagePrevious", "panelImageNext",
    "panelImageOpen", "panelImageClose", "panelImagePreview",
    "panelImageSourceUser", "panelImageSourceTool", "panelImageSourceAssistant",
  ]) {
    assert.equal(stringsCount(key), 6, `six languages carry ${key}`);
  }
});

test("a tool row's picture opens the panel, a message picture opens the lightbox, and a reload keeps the picture", async () => {
  const app = fs.readFileSync(path.join(PAGES, "App.tsx"), "utf8");
  // One shared context module: the page and the thread rows must use the same objects, or a row's
  // click falls through to the no-op default instead of reaching the page.
  assert.match(app, /from "@\/lib\/thread-context"/, "the page uses the shared thread contexts");
  assert.equal(
    (app.match(/const (?:ImagePreviewContext|ConversationCwdContext|ConversationIdContext|OpenReviewContext|OpenFileContext|WidgetSendContext) = createContext/g) ?? []).length,
    0,
    "the page must not shadow a shared thread context",
  );
  // The picture context takes the path and where it opens, so the panel can re-read a file.
  assert.match(app, /const openPicture = useCallback\(\(src: string, alt: string, path\?: string, mode: ImagePreviewMode = "panel"\)/);
  assert.match(app, /openPanel\("image"\)/, "opening a tool picture opens that panel");
  assert.match(app, /onClick=\{\(\) => open\(src, alt, path, "lightbox"\)\}/, "a message picture opens the centred lightbox");
  const steps = fs.readFileSync(path.join(PAGES, "components", "thread-steps.tsx"), "utf8");
  assert.match(steps, /function ReadImageFallback\(/, "an old row can still fetch its picture by path");
  assert.match(steps, /data-testid="tool-image"/, "the tool row draws the picture");
  assert.match(steps, /onClick=\{\(\) => open\(src, alt, path, "lightbox"\)\}/, "a tool picture opens in the centred lightbox");
  assert.match(steps, /item\.images/, "multiple pictures returned by one call are drawn");

  const { reduceEvent } = await import("../desktop/renderer/src/lib/thread-items.js");
  const reloaded = reduceEvent([], {
    type: "tool", name: "read", args: { path: "shots/t0.jpg" }, output: "[read] shots/t0.jpg", ok: true,
    image: "/api/sessions/s/media/a.jpg",
  }, false);
  const row = reloaded[0];
  assert.equal(row.kind, "tool");
  assert.equal(row.kind === "tool" ? row.image : null, "/api/sessions/s/media/a.jpg", "a journal replay keeps the picture");
  const multi = reduceEvent([], {
    type: "tool_end", name: "code", args: { command: "code: batch" }, output: "[code] done", ok: true,
    images: ["data:image/png;base64,AA", "data:image/png;base64,BB"],
  }, true);
  const codeRow = multi.find((item) => item.kind === "tool");
  assert.equal(codeRow?.kind === "tool" ? codeRow.image : null, "data:image/png;base64,AA");
  assert.deepEqual(codeRow?.kind === "tool" ? codeRow.images : null, ["data:image/png;base64,AA", "data:image/png;base64,BB"]);
});
