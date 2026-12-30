import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "desktop", "renderer", "src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

test("the Open menu lists associated apps, overflow, reveal, save-as and both path copies in order", () => {
  const menu = read("components/open-file-menu.tsx");
  const iDirect = menu.indexOf("direct.map(");
  const iMore = menu.indexOf("<DropdownMenuSub>");
  const iReveal = menu.indexOf('data-testid="file-open-reveal"');
  const iSave = menu.indexOf('data-testid="file-open-save-as"');
  const iCopyAbs = menu.indexOf('data-testid="file-open-copy-abs"');
  const iCopyRel = menu.indexOf('data-testid="file-open-copy-rel"');
  for (const idx of [iDirect, iMore, iReveal, iSave, iCopyAbs, iCopyRel]) {
    assert.ok(idx >= 0, `every section exists (got ${idx})`);
  }
  assert.ok(iDirect < iMore && iMore < iReveal && iReveal < iSave && iSave < iCopyAbs && iCopyAbs < iCopyRel,
    "menu sections keep the agreed visual order");

  assert.match(menu, /dropdown-menu.*DropdownMenuSub/s);
  assert.match(menu, /t\("fileMenuDefaultBadge"\)/, "default badge renders on default candidates");
  assert.match(menu, /actions\.chooseAnother/, "choose-another-app opens the OS Open With dialog");
  assert.doesNotMatch(menu, /title="[^"]*"/, "no native title tooltips");
});

test("one-off menu picks never mutate the Settings default opener, and icons fail over safely", () => {
  const menu = read("components/open-file-menu.tsx");
  assert.doesNotMatch(menu, /setFileOpener\(/, "picking an app in the menu must not write localStorage opener");
  assert.doesNotMatch(menu, /localStorage\.setItem/, "menu does not write localStorage directly");
  assert.match(menu, /useFileOpener\(\)/, "the primary split button still reads the Settings preference");
  assert.match(menu, /onError=\{\(\) => setFailedKey\(key\)\}/, "broken icon URLs fall back per image without sticky cross-file state");
  assert.match(menu, /inflightByExt/, "concurrent requests for the same extension share one query instead of racing");
  assert.match(menu, /extensionCacheKey/, "associated apps are cached by extension so repeat files render immediately");
  assert.match(menu, /SharedFileOpenConfirmHost/, "executable confirmation is rendered by a dedicated host component");
  // A single host mounted at the application root survives row menus, branches and panels unmounting.
  const appSource = read("App.tsx");
  assert.match(appSource, /<SharedFileOpenConfirmHost \/>/, "App mounts exactly one persistent confirmation host at its root");
  assert.equal(appSource.split("<SharedFileOpenConfirmHost").length - 1, 1, "only one persistent host in App");
  assert.doesNotMatch(menu, /<SharedFileOpenConfirmHost\s*\/>/, "menu surfaces do not mount per-menu hosts that unmount");
});

test("all three entry surfaces render the shared Open menu", () => {
  const filesPanel = read("panels/files-panel.tsx");
  assert.match(filesPanel, /<OpenFileSplitButton\b/, "preview header uses OpenFileSplitButton");
  assert.match(filesPanel, /<OpenFileRowMenuItems\b/, "file rows offer associated apps and file actions");

  const app = read("App.tsx");
  assert.match(app, /<OpenFileMenuButton\b/, "changed file card offers the Open dropdown");

  const review = read("panels/review-panel.tsx");
  assert.match(review, /<OpenFileMenuButton\b/, "review row offers the Open dropdown");
});

test("every Open menu string exists in all six panel locales", () => {
  const strings = read("panels/strings.ts");
  const keys = [
    "fileMenuOpen", "fileMenuOpenWithApp", "fileMenuOpenWithDefault", "fileMenuDefaultBadge",
    "fileMenuMoreApps", "fileMenuChooseApp", "fileMenuRevealWin", "fileMenuRevealMac", "fileMenuRevealLinux",
    "fileMenuSaveAs", "fileMenuCopyAbs", "fileMenuCopyRel", "fileMenuCopied", "fileMenuSaved",
    "fileMenuSaveFailed", "fileMenuSaveUnsupported", "fileMenuExecTitle", "fileMenuExecBody",
    "fileMenuExecConfirm", "fileMenuCancel",
  ];
  for (const key of keys) {
    const matches = strings.match(new RegExp(`^\\s+${key}: `, "gm")) ?? [];
    assert.equal(matches.length, 6, `${key} is present in all six dictionaries`);
  }
});
