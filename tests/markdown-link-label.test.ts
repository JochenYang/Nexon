import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { shortLinkLabel } from "../desktop/renderer/src/lib/link-label.js";

const RENDERER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "desktop", "renderer", "src");

test("a long bare URL shows a short label while a titled Markdown link keeps its text", () => {
  const long = "https://docs.example.com/guide/project/detail/card_0000000000000000001_ext?_withType=true&tab_name=workshop&space=%22ext_personal%22&page_token=abc123";
  assert.equal(shortLinkLabel(long, long), "docs.example.com/guide/project/detail/…", "query and the rest of the path are dropped");
  // A Markdown link with its own title text is not an autolink and keeps what the model wrote.
  assert.equal(shortLinkLabel("作品详情", long), null);
  // A short address is readable as is.
  assert.equal(shortLinkLabel("https://example.com", "https://example.com"), null);
  assert.equal(shortLinkLabel("https://example.com/a/b", "https://example.com/a/b"), null);
  // The trailing slash and www prefix do not make a different label.
  assert.equal(shortLinkLabel("https://www.example.com/some/very/long/path/segment/that/keeps/going/on/and/on", "https://www.example.com/some/very/long/path/segment/that/keeps/going/on/and/on"), "example.com/some/very/long/path/segment/…");
  // Text that is not an address is never shortened.
  assert.equal(shortLinkLabel("see the docs", "https://example.com"), null);
});

test("the Markdown link component uses the short label and keeps the full address in href", () => {
  const source = fs.readFileSync(path.join(RENDERER, "lib", "markdown.tsx"), "utf8");
  assert.match(source, /a: \(\{ href, children \}\) => \{[\s\S]{0,200}shortLinkLabel\(markdownCodeText\(children\), href\)/);
  assert.match(source, /<a href=\{href\}>\{label \?\? children\}<\/a>/, "the full address stays in href");
});
