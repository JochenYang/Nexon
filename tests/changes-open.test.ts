import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

test("changed files and review panel expose local open button, ThoughtRow throttles scroll, keepServer logs misses", () => {
  const app = read("desktop/renderer/src/App.tsx");
  assert.match(app, /OpenFileContext[\s\S]*from "@\/lib\/thread-context"/, "the page uses the shared open-file context");
  assert.match(app, /void openFileWithOpener\(cwd, filePath\)\.catch/);

  const changedFile = app.match(/function ChangedFile\([\s\S]*?\n\}\r?\n/)?.[0] ?? "";
  assert.ok(changedFile.length > 0, "ChangedFile component exists");
  assert.match(changedFile, /testId="changed-file-open"/);
  assert.match(changedFile, /openFile\(file\.path\)/);
  assert.match(changedFile, /<OpenFileMenuButton/, "the local open control is now a split button with the Open dropdown");
  // The open button has to be a sibling of the row's toggle button: a button inside a button is
  // invalid markup and the row's click would swallow it. Read the toggle's own span and require the
  // open button to sit after it, so nesting fails instead of passing on a vacuous slice.
  const toggleStart = changedFile.indexOf("<button");
  const toggleEnd = changedFile.indexOf("</button>", toggleStart);
  assert.ok(toggleStart >= 0 && toggleEnd > toggleStart, "the row's toggle button is found");
  assert.ok(
    !changedFile.slice(toggleStart, toggleEnd).includes('testId="changed-file-open"'),
    "open button is not nested inside the toggle button",
  );
  assert.ok(
    changedFile.indexOf('testId="changed-file-open"') > toggleEnd,
    "open button is a sibling after the toggle button",
  );

  const steps = read("desktop/renderer/src/components/thread-steps.tsx");
  const thoughtRow = steps.match(/function ThoughtRow\([\s\S]*?\n\}\r?\n/)?.[0] ?? "";
  assert.ok(thoughtRow.length > 0, "ThoughtRow component exists");
  assert.match(thoughtRow, /const frame = requestAnimationFrame\(toNewest\)/, "streaming auto-scroll is rAF-throttled");

  const review = read("desktop/renderer/src/panels/review-panel.tsx");
  assert.match(review, /testId="review-file-open"/);
  assert.match(review, /void openFileWithOpener\(cwd, file\.path\)/);
  const openPos = review.indexOf('testId="review-file-open"');
  const readOnlyPos = review.indexOf("{!readOnly ? (");
  assert.ok(openPos > 0 && readOnlyPos > openPos, "review-file-open is rendered for read-only turn diffs too");

  const main = read("desktop/app-main.js");
  const keepServer = main.match(/function keepServer\([\s\S]*?\n\}\r?\n/)?.[0] ?? "";
  assert.ok(keepServer.length > 0, "keepServer exists");
  assert.match(keepServer, /AbortSignal\.timeout\(10_000\)/);
  assert.match(keepServer, /misses >= 3/);
  assert.match(keepServer, /service ping missed/);
  assert.match(keepServer, /restarting local service after 3 consecutive missed pings/);

  const i18n = read("desktop/renderer/src/i18n.tsx");
  assert.equal(i18n.split("openFileLocally:").length - 1, 6, "openFileLocally present in all 6 locales");
});

test("mention panel drops stale rows, Escape dismisses the whole token, and the open buttons name the preference", () => {
  const composer = read("desktop/renderer/src/components/agents/conversation-composer.tsx");
  // Escape has to keep the panel closed for the rest of the token, so the dismissal is keyed by
  // where the token starts rather than by the query typed since.
  assert.match(composer, /const mentionKey = mentionMatch \? String\(mentionMatch\.start\) : null;/);
  // The rows must belong to the query in the header: the previous answer is dropped before the new
  // one is asked for, or Enter inserts a path the person never typed.
  assert.match(composer, /setMentionFiles\(\[\]\);\s*setMentionNote\(null\);\s*setMentionLoading\(true\)/);

  const strings = read("desktop/renderer/src/panels/strings.ts");
  assert.equal(strings.split("filesOpenPreferred:").length - 1, 6, "filesOpenPreferred present in all 6 locales");
  const review = read("desktop/renderer/src/panels/review-panel.tsx");
  const image = read("desktop/renderer/src/panels/image-panel.tsx");
  assert.match(review, /label=\{t\("filesOpenPreferred"\)\}/, "review names the preference, not the system default");
  assert.match(image, /data-testid="image-lightbox"/, "image panel opens pictures in its own lightbox instead of naming an opener");
  assert.doesNotMatch(image, /openFileWithOpener/, "image panel never hands a picture to an external opener");

  const main = read("desktop/app-main.js");
  const keepServer = main.match(/function keepServer\([\s\S]*?\n\}\r?\n/)?.[0] ?? "";
  assert.ok(keepServer.length > 0, "keepServer exists");
  assert.match(
    keepServer,
    /const gone = misses > 0 && serviceStarted && servicePid > 0 && !processAlive\(servicePid\)/,
    "a service process that is gone restarts at once instead of waiting out the grace",
  );
  assert.match(keepServer, /its process is gone/);
});
