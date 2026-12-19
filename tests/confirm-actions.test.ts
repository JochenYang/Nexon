import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const RENDERER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "desktop", "renderer", "src");

function read(relative: string): string {
  return fs.readFileSync(path.join(RENDERER, relative), "utf8");
}

test("destructive workspace actions require confirmation and clear-assistant resets local thread state", () => {
  const app = read("App.tsx");
  assert.match(app, /import \{ ConfirmModal \} from "\.\/components\/confirm-modal"/, "App imports shared ConfirmModal");
  assert.match(app, /setConfirmAction\(\{ kind: "clear-assistant", id: sessionId \}\)/, "assistant clear opens confirmation");
  assert.match(app, /setConfirmAction\(\{ kind: "delete-session", id: sessionId \}\)/, "header session delete opens confirmation");
  assert.match(app, /setConfirmAction\(\{ kind: "remove-project", path: projectPath, name \}\)/, "sidebar project removal opens confirmation");
  assert.match(app, /if \(action === "clear"\) \{\s*setConfirmAction\(\{ kind: "clear-goal", id: sessionId \}\);/, "goal clear opens confirmation");

  // Reset must clear local thread state directly (including context breakdown and right-hand panels)
  // rather than calling openSession(id) with the unchanged id, and handle reset SSE events too.
  const helper = app.match(/const applyResetState = useCallback\([\s\S]*?\}, \[\]\);/)?.[0] ?? "";
  assert.ok(helper.length > 0, "shared applyResetState helper exists");
  assert.match(helper, /setSession\(state\)/, "applies returned fresh session state");
  assert.match(helper, /setItems\(\[\]\)/, "clears rendered messages immediately");
  assert.match(helper, /setBreakdown\(null\)/, "clears context breakdown");
  assert.match(helper, /setFolderRefresh\(\(value\) => value \+ 1\)/, "refreshes right-hand panels");
  assert.match(helper, /trackRef\.current = newTrack\(\)/, "resets sequence tracker");

  const clearBranch = app.match(/if \(action\.kind === "clear-assistant"\) \{[\s\S]*?await loadOverview\(\);/)?.[0] ?? "";
  assert.ok(clearBranch.length > 0, "clear-assistant confirmation branch exists");
  assert.match(clearBranch, /api\.resetSession\(action\.id\)/, "calls resetSession");
  assert.match(clearBranch, /applyResetState\(data\.state\)/, "uses applyResetState after reset");
  assert.ok(!/openSession\(/.test(clearBranch), "must not rely on no-op openSession with unchanged id");

  const sseReset = app.match(/if \(event\.type === "reset"\) \{[\s\S]*?return;\s*\}/)?.[0] ?? "";
  assert.ok(sseReset.length > 0, "SSE reset handler exists");
  assert.match(sseReset, /pending\.length = 0/, "drops buffered pre-reset events");
  assert.match(sseReset, /applyResetStateRef\.current\(/, "resets UI state from reset SSE event");

  const deleteBranch = app.match(/\} else if \(action\.kind === "delete-session"\) \{[\s\S]*?\} else if \(action\.kind === "remove-project"\)/)?.[0] ?? "";
  assert.match(deleteBranch, /api\.remove\(action\.id\)/, "delete-session deletes action.id explicitly");
  assert.ok(!/await remove\(\)/.test(deleteBranch), "delete-session must not rely on closure remove()");

  for (const name of ["flagSession", "deleteSession", "togglePin", "commitRename", "archive"]) {
    const fn = app.match(new RegExp(`const ${name} = useCallback\\(async[\\s\\S]*?\\}, \\[`))?.[0] ?? "";
    assert.ok(fn.length > 0, `${name} callback exists`);
    assert.match(fn, /try \{[\s\S]*?\} catch \(failure\) \{[\s\S]*?status: "error"/, `${name} catches failures and shows error toast`);
  }

  const sidebar = read("sidebar.tsx");
  const removeProjectMenu = sidebar.match(/icon=\{FolderMinus\}[\s\S]*?onRemoveProject\(cwd\);/)?.[0] ?? "";
  assert.ok(removeProjectMenu.length > 0, "sidebar remove-project menu item exists");
  assert.ok(!/updateFold\(/.test(removeProjectMenu), "must not delete fold state before removal is confirmed");

  const viteConfig = fs.readFileSync(path.join(RENDERER, "..", "vite.config.ts"), "utf8");
  assert.match(viteConfig, /import\.meta\.dirname/, "vite config uses import.meta.dirname");
  assert.ok(!/\b__dirname\b/.test(viteConfig), "vite config does not use deprecated __dirname");

  const tools = read("settings/pages/tools.tsx");
  assert.match(tools, /<ConfirmButton[\s\S]*?testId="archived-delete"/, "archived session deletion requires two-step ConfirmButton");
});
