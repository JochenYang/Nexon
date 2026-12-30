import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

/**
 * The preview shell is a component rather than a route, so its contract is read from the page's
 * own source the way the image-panel test does.
 */

const SRC = path.join(process.cwd(), "desktop", "renderer", "src");
const panel = fs.readFileSync(path.join(SRC, "panels", "files-panel.tsx"), "utf8");
const strings = fs.readFileSync(path.join(SRC, "panels", "strings.ts"), "utf8");

test("the preview shell offers refresh, Open split menu (with path copies inside), full screen, download and Ask Nexon", () => {
  assert.match(panel, /data-testid="files-refresh"/, "refresh is a header action");
  assert.match(panel, /<OpenFileSplitButton/, "the Open split button is a header action for every previewed file");
  assert.doesNotMatch(panel, /<OpenFileSplitButton[^>]*disabled/, "the Open menu is not restricted to open-browser files");
  assert.match(panel, /data-testid="files-ask"/, "Ask Nexon is a header action");
  assert.match(panel, /data-testid="files-fullscreen"/, "full screen is a header action");
  assert.match(panel, /data-testid="files-download"/, "download stays");
  assert.match(panel, /nexon:composer-fill/, "Ask Nexon prefills the composer");
  assert.match(panel, /t\("filesAskPrompt", \{ path, cwd \}\)/, "the prefill names the file path and folder in the page's language");
  assert.match(panel, /descriptor\.actions\.includes\("refresh"\)/, "actions come from the service descriptor");
  assert.match(panel, /descriptor\.actions\.includes\("fullscreen"\)/);
  assert.match(panel, /descriptor\.actions\.includes\("ask"\)/);
  assert.doesNotMatch(panel, /title="[^"]*"/, "no native title tooltips");

  // Copy path lives inside the shared Open menu (both absolute and relative) instead of a lone header icon.
  const menu = fs.readFileSync(path.join(SRC, "components", "open-file-menu.tsx"), "utf8");
  assert.match(menu, /data-testid="file-open-copy-abs"/);
  assert.match(menu, /data-testid="file-open-copy-rel"/);
});

test("the preview shell keeps history back/forward and restores it per folder", () => {
  assert.match(panel, /data-testid="files-history-back"/);
  assert.match(panel, /data-testid="files-history-forward"/);
  assert.match(panel, /filesNavCache/, "history is kept beside the folder navigation");
  assert.match(panel, /onHistoryStep=\{historyStep\}/);
});

test("every preview action has a word in all six languages", () => {
  for (const key of ["filesRefresh", "filesCopyPath", "filesPathCopied", "filesFullscreen", "filesExitFullscreen", "filesAsk", "filesHistoryBack", "filesHistoryForward"]) {
    const matches = strings.match(new RegExp(`^\\s+${key}: `, "gm")) ?? [];
    assert.equal(matches.length, 6, `${key} is present in all six dictionaries`);
  }
});
