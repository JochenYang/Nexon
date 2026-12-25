import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "desktop", "renderer", "src");
const read = (file: string) => fs.readFileSync(path.join(SRC, file), "utf8");

test("the running-turn status line sits above the composer, outside the scrolling thread", () => {
  const app = read("App.tsx");
  const scrollerEnd = app.lastIndexOf("</MessageScroller>");
  const progress = app.lastIndexOf("<TurnProgress items={items} />");
  assert.ok(scrollerEnd > 0, "the thread scroller closes in the page");
  assert.ok(progress > scrollerEnd, "the progress line is drawn after the scroller, not inside it");
  assert.match(app, /data-testid="turn-progress-fixed"[\s\S]{0,180}<TurnProgress items=\{items\} \/>/);
});

test("workspace rows keep state icons without numeric count badges", () => {
  const sidebar = read("sidebar.tsx");
  assert.match(sidebar, /showCounts = true/, "task rows keep their count support");
  assert.match(sidebar, /<WorkspaceStatusBadge[\s\S]{0,240}showCounts=\{false\}/, "project rows pass showCounts false");
  assert.ok((sidebar.match(/showCounts \? <span>/g) ?? []).length >= 3, "every active-state badge hides its number");
  assert.match(sidebar, /if \(showCounts && !open && hasChildren && !hasAlert\)/, "idle counts are hidden with the rest");
});

test("usage models, trend and sessions stay bounded and scroll internally", () => {
  const usage = read("settings/pages/usage.tsx");
  assert.ok((usage.match(/max-h-\[18rem\][^"]*overflow-y-auto/g) ?? []).length >= 2, "both lists cap their height and scroll");
  assert.match(usage, /data-testid="usage-models-list"/);
  assert.match(usage, /data-testid="usage-sessions-list"/);
  assert.match(usage, /className="sticky top-0 z-10[\s\S]{0,120}bg-background/, "the session table header stays visible while scrolling");
  assert.match(usage, /className="flex min-h-44 flex-1 items-end gap-1 pt-3/, "the trend chart fills the card height so bars sit near the bottom edge");
});

test("the image panel receives every picture of the open conversation and starts over per session", () => {
  const app = read("App.tsx");
  assert.match(app, /collectSessionImages\(items, attachmentItems, sessionId\)/);
  assert.match(app, /imageHistory=\{conversationImages\}/);
  assert.match(app, /useEffect\(\(\) => \{ setPanelImage\(null\); \}, \[sessionId\]\)/, "a picture from the last conversation is dropped on switch");
  const index = read("panels/index.tsx");
  assert.match(index, /<ImagePanel key=\{sessionId \?\? "no-session"\}/, "the panel's selection resets with the conversation");
});

test("the models page scrolls as a whole so the provider card and its transfer row are reachable", () => {
  const index = read("settings/index.tsx");
  assert.match(index, /page === "models" \? "flex items-start overflow-y-auto"/, "the models content does not stretch to a fixed-height box");
  const models = read("settings/pages/models.tsx");
  assert.match(models, /<div className="flex min-w-0 flex-col gap-4">/, "the models page asks for its content height");
  assert.doesNotMatch(models, /min-h-0 min-w-0 flex-1/, "the providers tab panel must not shrink inside the page scroller");
  const providers = read("settings/pages/providers.tsx");
  assert.match(providers, /title=\{t\("cardProviders"\)\}[\s\S]{0,80}className="shrink-0"/, "the provider card is not compressed by a flex parent");
});
