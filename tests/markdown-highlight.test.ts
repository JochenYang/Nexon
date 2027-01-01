import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { createServer } from "../desktop/renderer/node_modules/vite/dist/node/index.js";

test("fenced markdown with a known language renders CodeBlock in that language, not text", async () => {
  const rendererRoot = path.resolve(import.meta.dirname, "../desktop/renderer");
  const server = await createServer({
    root: rendererRoot,
    configFile: path.join(rendererRoot, "vite.config.ts"),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  try {
    const React = (await import("../desktop/renderer/node_modules/react/index.js")).default;
    const { renderToStaticMarkup } = await import("../desktop/renderer/node_modules/react-dom/server.node.js");
    const ReactMarkdownMod = await server.ssrLoadModule("react-markdown");
    const remarkMod = await server.ssrLoadModule("remark-gfm");
    const { createMarkdownComponents } = await server.ssrLoadModule("/src/lib/markdown.tsx") as typeof import("../desktop/renderer/src/lib/markdown.js");
    const GrowingBlock = ({ children }: { children: unknown }) => React.createElement("div", { className: "grow" }, children);
    const comps = createMarkdownComponents({
      wrapBlock: (node: unknown) => React.createElement(GrowingBlock, null, node),
      isBlockElement: (node: unknown) => (node as { type?: unknown } | null)?.type === GrowingBlock,
    });
    const html = renderToStaticMarkup(React.createElement(ReactMarkdownMod.default, { remarkPlugins: [remarkMod.default], components: comps }, "```ts\nconst x: number = 1;\n```"));
    assert.ok(html.toUpperCase().includes("TYPESCRIPT"), `expected typescript CodeBlock language, got: ${html.slice(0, 400)}`);
    assert.equal(html.includes(">TEXT<"), false, `fenced ts block fell back to TEXT language: ${html.slice(0, 400)}`);
    // Language-less fenced block: plain pre container, no CodeBlock with TEXT and no nested <pre><pre>.
    const plainHtml = renderToStaticMarkup(React.createElement(ReactMarkdownMod.default, { remarkPlugins: [remarkMod.default], components: comps }, "```\nplain text line\n```"));
    assert.ok(plainHtml.includes("<pre"), `language-less block should render a pre container: ${plainHtml}`);
    assert.equal(/<pre[^>]*>\s*<div[^>]*>[^]*?<pre/.test(plainHtml), false, "must not nest a CodeBlock pre inside an outer pre");
    assert.equal(plainHtml.toUpperCase().includes("TEXT</span>"), false, `language-less block should not show TEXT label: ${plainHtml.slice(0, 300)}`);

    // Links: a long bare address shows a short label while href keeps the full address; a Markdown
    // link with its own title, a short address and a mailto link keep exactly what the model wrote.
    const long = "https://docs.example.com/guide/project/detail/card_0000000000000000001_ext?_withType=true&tab_name=workshop";
    const links = [
      "see " + long,
      "[作品详情](" + long + ")",
      "short https://example.com/a/b",
      "mail [us](mailto:hi@example.com)",
    ].join("\n\n");
    const linkHtml = renderToStaticMarkup(React.createElement(ReactMarkdownMod.default, { remarkPlugins: [remarkMod.default], components: comps }, links));
    const anchors = [...linkHtml.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((match) => ({ href: match[1], text: match[2] }));
    const bare = anchors.find((anchor) => anchor.href.startsWith("https://docs.example.com/"));
    assert.ok(bare, `the bare long URL should render as a link: ${linkHtml.slice(0, 500)}`);
    assert.equal(bare!.text, "docs.example.com/guide/project/detail/…", "the bare long URL's visible text is the short label");
    assert.ok(bare!.href.includes("card_0000000000000000001_ext?_withType=true"), "href keeps the full address");
    const titled = anchors.filter((anchor) => anchor.href.startsWith("https://docs.example.com/")).at(-1);
    assert.equal(titled!.text, "作品详情", "a Markdown link with its own title keeps it");
    assert.ok(anchors.some((anchor) => anchor.href === "https://example.com/a/b" && anchor.text === "https://example.com/a/b"), "a short URL is left as is");
    assert.ok(anchors.some((anchor) => anchor.href === "mailto:hi@example.com" && anchor.text === "us"), "a mailto link is left as written");
  } finally {
    await server.close();
  }
});
