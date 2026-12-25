import assert from "node:assert/strict";
import { test } from "node:test";

import {
  PREVIEW_ASSET, PREVIEW_AUDIO, PREVIEW_IMAGE, PREVIEW_NAVIGATION_GUARD, PREVIEW_TEXT, PREVIEW_VIDEO,
  injectPreviewBase, injectPreviewGuard, previewDescriptor, previewDocumentCsp,
} from "../src/preview-types.js";

test("every preview kind gets one renderer and a fixed set of header actions", () => {
  const full = ["refresh", "open-browser", "copy-path", "download", "fullscreen", "ask"];

  const html = previewDescriptor("index.html", "text");
  assert.equal(html.renderer, "html");
  assert.equal(html.sandbox, "allow-scripts");
  assert.equal(html.allow, "");
  assert.equal(html.referrerPolicy, "no-referrer");
  assert.deepEqual(html.actions.slice(0, 2), ["code", "preview"]);

  const svg = previewDescriptor("logo.svg", "text");
  assert.equal(svg.renderer, "svg");
  assert.equal(svg.sandbox, "", "SVG stays a static drawing");
  assert.deepEqual(svg.actions.slice(0, 2), ["code", "preview"]);

  const md = previewDescriptor("README.md", "text");
  assert.equal(md.renderer, "markdown");
  assert.equal(md.sandbox, undefined);

  const json = previewDescriptor("data.json", "text");
  assert.equal(json.renderer, "json");
  assert.deepEqual(json.actions.slice(0, 2), ["code", "preview"]);

  const csv = previewDescriptor("rows.csv", "text");
  assert.equal(csv.renderer, "table");
  assert.equal(csv.actions.includes("code"), false, "a table has no code/preview toggle");
  assert.deepEqual(csv.actions, full);

  const txt = previewDescriptor("notes.txt", "text");
  assert.equal(txt.renderer, "text");
  assert.deepEqual(txt.actions, full);

  assert.deepEqual(previewDescriptor("shot.png", "image"), { renderer: "image", actions: full });
  assert.equal(previewDescriptor("doc.pdf", "pdf").renderer, "pdf");
  assert.equal(previewDescriptor("clip.mp4", "media", "video").renderer, "video");
  assert.equal(previewDescriptor("clip.mp4", "media", "audio").renderer, "audio");
  assert.deepEqual(previewDescriptor("big.bin", "large").actions.includes("fullscreen"), false);
  assert.equal(previewDescriptor("x", "missing").renderer, "none");
  assert.equal(previewDescriptor("dir", "directory").renderer, "none");
  assert.equal(previewDescriptor("unknown.xyz", "binary").renderer, "binary");
});

test("the asset allowlist stays static and refuses documents and data", () => {
  assert.equal(PREVIEW_ASSET[".css"], "text/css; charset=utf-8");
  assert.equal(PREVIEW_ASSET[".js"], "text/javascript; charset=utf-8");
  assert.equal(PREVIEW_ASSET[".woff2"], "font/woff2");
  assert.equal(PREVIEW_ASSET[".svg"], "image/svg+xml");
  for (const refused of [".html", ".htm", ".json", ".txt", ".md", ".wasm", ".docx", ".pdf", ".map"]) {
    assert.equal(PREVIEW_ASSET[refused], undefined, `${refused} is not a preview asset`);
  }
  // The image/audio/video and text tables are the same source of truth the page reads for kinds.
  assert.equal(PREVIEW_IMAGE[".png"], "image/png");
  assert.equal(PREVIEW_AUDIO[".mp3"], "audio/mpeg");
  assert.equal(PREVIEW_VIDEO[".webm"], "video/webm");
  assert.equal(PREVIEW_TEXT.has(".csv"), true);
  assert.equal(PREVIEW_TEXT.has(".html"), true);
});

test("the HTML document CSP allows only the folder's capability route and inline code", () => {
  const source = "http://127.0.0.1:1234/api/workbench/file-dir/";
  const csp = previewDocumentCsp(source);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /sandbox allow-scripts/);
  assert.match(csp, new RegExp(`base-uri ${source}`));
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /frame-src 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /form-action 'none'/);
  assert.doesNotMatch(csp, /allow-same-origin|allow-popups|allow-forms|allow-top-navigation/);
});

test("the base tag lands in the head, or a head is made, without changing the page", () => {
  const base = "/api/workbench/file-dir/x/1.sig/";
  assert.equal(
    injectPreviewBase("<!doctype html><html><head><meta charset=\"utf-8\"></head><body>hi</body></html>", base),
    `<!doctype html><html><head><base href="${base}"><meta charset="utf-8"></head><body>hi</body></html>`,
  );
  assert.equal(
    injectPreviewBase("<html><body>hi</body></html>", base),
    `<html><head><base href="${base}"></head><body>hi</body></html>`,
  );
  assert.equal(
    injectPreviewBase("<!doctype html><p>hi</p>", base),
    `<!doctype html><head><base href="${base}"></head><p>hi</p>`,
  );
  assert.equal(injectPreviewBase("<p>hi</p>", base), `<head><base href="${base}"></head><p>hi</p>`);
});

test("the preview page blocks link and form navigation without touching the page body", () => {
  assert.match(PREVIEW_NAVIGATION_GUARD, /a\[href\]/);
  assert.match(PREVIEW_NAVIGATION_GUARD, /form/);
  assert.match(PREVIEW_NAVIGATION_GUARD, /preventDefault/);
  const page = "<!doctype html><html><head><base href=\"/x/\"></head><body><a href=\"https://example.com\">x</a></body></html>";
  const guarded = injectPreviewGuard(page);
  assert.ok(guarded.includes(`${PREVIEW_NAVIGATION_GUARD}</head>`), "the guard sits at the end of the head");
  assert.ok(guarded.endsWith("<body><a href=\"https://example.com\">x</a></body></html>"), "the body is unchanged");
  assert.equal(injectPreviewGuard("<p>hi</p>"), `${PREVIEW_NAVIGATION_GUARD}<p>hi</p>`);
});
