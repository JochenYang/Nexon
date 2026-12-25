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
  } finally {
    await server.close();
  }
});
