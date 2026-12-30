import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSystemOpenSpec } from "../src/server.js";

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

test("default file opener preference is unified across Settings, Files, Review, Image and ChangedFile", () => {
  const helper = read("desktop/renderer/src/lib/file-opener.ts");
  assert.match(helper, /export const DEFAULT_FILE_OPENER: FileOpenerId = "system"/);
  assert.match(helper, /openFileWithOpener/);
  assert.match(helper, /useFileOpener/);

  const general = read("desktop/renderer/src/settings/pages/general.tsx");
  assert.match(general, /data-testid="file-opener-select"/);
  assert.match(general, /useFileOpener\(\)/);

  const entries = read("desktop/renderer/src/settings/entries.ts");
  assert.match(entries, /\["cardFiles",/);
  assert.match(entries, /\["fileOpener",/);

  const strings = read("desktop/renderer/src/settings/strings.ts");
  for (const key of ["cardFiles:", "fileOpener:", "fileOpenerHint:", "fileOpenerSystem:", "fileOpenerExplorer:"]) {
    assert.equal(strings.split(key).length - 1, 6, `${key} present in all 6 locales`);
  }

  const filesPanel = read("desktop/renderer/src/panels/files-panel.tsx");
  assert.match(filesPanel, /openMenuEntry\(entry\.path, opener\)/, "files list ... menu opens with a non-default preferred app");
  assert.match(filesPanel, /<OpenFileRowMenuItems/, "files list ... menu includes the shared open actions");
  assert.match(filesPanel, /includeReveal=\{opener !== "explorer"\}/, "reveal stays reachable from ... and avoids duplicating when preference is explorer");
  assert.match(filesPanel, /const \[opener\] = useFileOpener\(\)/);

  const imagePanel = read("desktop/renderer/src/panels/image-panel.tsx");
  assert.match(imagePanel, /setLightboxId\(item\.id\)/, "pressing a history picture opens the centred lightbox in the panel");
  assert.doesNotMatch(imagePanel, /openFileWithOpener/, "picture gallery opens its own lightbox rather than the preferred system app");

  const reviewPanel = read("desktop/renderer/src/panels/review-panel.tsx");
  assert.match(reviewPanel, /void openFileWithOpener\(cwd, file\.path\)/);

  const app = read("desktop/renderer/src/App.tsx");
  assert.match(app, /void openFileWithOpener\(cwd, filePath\)/);
});

test("buildSystemOpenSpec keeps Windows Explorer visible and passes /select without a space", () => {
  const fileTarget = "C:\\Users\\Alice\\my folder\\demo.html";
  assert.deepEqual(
    buildSystemOpenSpec("win32", "reveal", fileTarget, false),
    {
      command: "explorer.exe",
      args: [`/select,"${fileTarget}"`],
      windowsVerbatimArguments: true,
      windowsHide: false,
    },
  );
  assert.deepEqual(
    buildSystemOpenSpec("win32", "reveal", "C:\\Users\\Alice\\my folder", true),
    {
      command: "explorer.exe",
      args: ["C:\\Users\\Alice\\my folder"],
      windowsVerbatimArguments: false,
      windowsHide: false,
    },
  );
  assert.deepEqual(
    buildSystemOpenSpec("win32", "open", fileTarget, false),
    {
      command: "explorer.exe",
      args: [fileTarget],
      windowsVerbatimArguments: false,
      windowsHide: false,
    },
  );
  assert.deepEqual(
    buildSystemOpenSpec("darwin", "reveal", "/tmp/a.txt", false),
    { command: "open", args: ["-R", "/tmp/a.txt"], windowsVerbatimArguments: false, windowsHide: false },
  );
  assert.deepEqual(
    buildSystemOpenSpec("darwin", "reveal", "/tmp/dir", true),
    { command: "open", args: ["/tmp/dir"], windowsVerbatimArguments: false, windowsHide: false },
  );
  const server = read("src/server.ts");
  assert.doesNotMatch(server, /spawnSync\(["']explorer["'][^)]*windowsHide:\s*true/);
  const web = read("src/web.ts");
  assert.doesNotMatch(web, /spawn\(opener,[^)]*windowsHide:\s*true/);
});
