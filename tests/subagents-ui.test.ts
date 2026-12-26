import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

test("subagents settings page places defaults first, supports filter/search, and uses Drawer editor with preserved testids", () => {
  const page = read("desktop/renderer/src/settings/pages/subagents.tsx");
  const defaultsIdx = page.indexOf('title={t("cardSubagentDefaults")}');
  const installedIdx = page.indexOf('title={t("cardSubagentInstalled")}');
  const problemsIdx = page.indexOf('title={t("cardSubagentProblems")}');
  assert.ok(defaultsIdx > 0 && installedIdx > defaultsIdx, "default routes card sits above installed sub-agents list");
  assert.ok(problemsIdx > installedIdx, "problems card stays below installed list");

  assert.match(page, /<Drawer[\s\S]*open=\{draft !== null\}/, "edits inside beUI Drawer instead of jumping away from list");
  assert.match(page, /backdropClassName="z-modal"/, "drawer backdrop uses semantic modal z-index token");

  const drawer = read("desktop/renderer/src/components/motion/drawer.tsx");
  assert.match(drawer, /initial=\{\{\s*opacity:\s*0\s*\}\}/, "drawer backdrop fades in on open");
  assert.match(drawer, /initial=\{reduce\s*\?\s*\{\s*opacity:\s*0\s*\}\s*:\s*\{\s*x:\s*offscreen\s*\}\}/, "drawer panel slides in on open");
  assert.match(drawer, /requestAnimationFrame/, "drawer waits for initial paint frame before starting enter slide");
  assert.match(drawer, /will-change-transform/, "drawer panel promotes transform onto compositor layer");
  assert.match(page, /data-testid="subagent-search"/);
  for (const tab of ["all", "readonly", "custom"]) {
    assert.match(page, new RegExp(`data-testid=\\{\`subagent-filter-\\$\\{key\\}\`\\}|"${tab}"`), `filter tab ${tab} exists`);
  }
  for (const testId of [
    "subagent-add",
    "subagent-reload",
    "subagent-back",
    "subagent-name",
    "subagent-description",
    "subagent-named-provider",
    "subagent-named-model",
    "subagent-effort",
    "subagent-tools-mode",
    "subagent-tools",
    "subagent-tools-other",
    "subagent-instructions",
    "subagent-save",
    "subagent-cancel",
    "subagent-remove",
    "subagent-remove-confirm",
  ]) {
    assert.ok(page.includes(testId), `preserves ${testId}`);
  }

  const strings = read("desktop/renderer/src/settings/strings.ts");
  for (const key of [
    "cardSubagentDefaults",
    "subagentTabAll",
    "subagentTabReadonly",
    "subagentTabCustom",
    "subagentSearchPlaceholder",
    "subagentFilterEmpty",
    "subagentTagReadonly",
    "subagentCustomModel",
    "subagentCustomModelHint",
    "subagentModelInheritMain",
    "subagentToolsReadonly",
    "subagentClose",
    "subagentFilePathHint",
    "subagentDirHint",
  ]) {
    assert.equal(strings.split(`${key}:`).length - 1, 6, `${key} present in all 6 locales`);
  }
});
