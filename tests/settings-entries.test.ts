import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { SETTINGS_ENTRIES, SETTINGS_PAGE_ORDER, SETTINGS_PAGE_TITLE, settingsCommands } from "../desktop/renderer/src/settings/entries.js";
import { settingTitles } from "../desktop/renderer/src/settings/locate.js";
import { SETTINGS_STRINGS } from "../desktop/renderer/src/settings/strings.js";
import { searchCommands } from "../desktop/renderer/src/lib/command-search.js";

/**
 * The settings search finds what the pages show. The list of entries is checked against the page
 * sources themselves, so a setting the window gains is found without anyone remembering to add it;
 * the matching is the command palette's own, asked the same way the palette asks it.
 */

const PAGES = path.join(process.cwd(), "desktop", "renderer", "src", "settings", "pages");

/** The keys a page file uses as a row's label or a card's title. An `aria-label` is not one. */
function labelledKeys(file: string): Set<string> {
  const source = fs.readFileSync(path.join(PAGES, file), "utf8");
  const keys = new Set<string>();
  for (const pattern of [/(?<![-A-Za-z])label=\{t\("([A-Za-z0-9_]+)"\)\}/g, /(?<![-A-Za-z])title=\{t\("([A-Za-z0-9_]+)"\)\}/g]) {
    for (const match of source.matchAll(pattern)) keys.add(match[1] ?? "");
  }
  return keys;
}

/**
 * Titles that say a save failed. They are a message about a setting, not the name of one, so the
 * search does not list them; each must still be in its page, or the exemption itself is stale.
 */
const MESSAGES = new Set(["mcpActionFailed", "hooksActionFailed", "rulesNotSaved", "webSearchFailure"]);

test("every labelled setting of every page is in the search list, and the list names nothing a page does not show", () => {
  const files = [...new Set(SETTINGS_ENTRIES.map((entry) => entry.file))];
  for (const file of files) {
    const source = fs.readFileSync(path.join(PAGES, file), "utf8");
    const shown = new Set([...labelledKeys(file)].filter((key) => !MESSAGES.has(key)));
    for (const message of MESSAGES) {
      if (source.includes(`"${message}"`)) assert.ok(labelledKeys(file).has(message), `${file}: ${message} is still a title there`);
    }
    const indexed = new Set(SETTINGS_ENTRIES.filter((entry) => entry.file === file).map((entry) => entry.key));
    const missing = [...shown].filter((key) => !indexed.has(key));
    // An entry may also name a tab of the page, which the source writes in another shape; what it
    // may not do is name a key the page never shows.
    const stale = [...indexed].filter((key) => !source.includes(`t("${key}"`));
    assert.deepEqual(missing, [], `${file}: labels the search cannot find`);
    assert.deepEqual(stale, [], `${file}: entries the page no longer shows`);
  }
});

test("every entry points at a page of the window, and every word it is found by exists", () => {
  const en = SETTINGS_STRINGS.en;
  for (const entry of SETTINGS_ENTRIES) {
    assert.ok(SETTINGS_PAGE_ORDER.includes(entry.page), `${entry.key}: page ${entry.page}`);
    assert.ok(en[entry.key].trim().length > 0, `${entry.key}: an English label`);
    assert.ok(en[SETTINGS_PAGE_TITLE[entry.page]].trim().length > 0, `${entry.page}: a title`);
  }
  // A page with no setting to find would be a page the search cannot reach.
  for (const id of SETTINGS_PAGE_ORDER) {
    assert.ok(SETTINGS_ENTRIES.some((entry) => entry.page === id), `${id}: has at least one entry`);
  }
});

/** The palette's items in one language, as the settings window builds them. */
function commands(locale: "en" | "zh-CN") {
  const table = SETTINGS_STRINGS[locale] as Record<string, string>;
  return settingsCommands((key) => table[key] ?? key);
}

/** The keys a query finds, in the palette's order. */
function found(query: string, locale: "en" | "zh-CN" = "en"): string[] {
  return searchCommands(commands(locale), query).map((item) => item.key);
}

test("a query finds a setting by its label in either language, and by the words kept for it", () => {
  assert.deepEqual(found("theme").slice(0, 2).sort(), ["cardTheme", "theme"]);
  assert.deepEqual(found("THEME").slice(0, 2).sort(), ["cardTheme", "theme"], "the match does not depend on case");
  assert.deepEqual(found("text size"), ["fontSize"]);
  assert.deepEqual(found("字体", "zh-CN").sort(), ["codeFont", "fontSize", "terminalFont"]);
  assert.deepEqual(found("快捷键", "zh-CN"), ["cardShortcuts"], "a word the label does not contain still finds it");
  // The English label is a keyword, so an English query finds a setting shown in another language.
  assert.deepEqual(found("theme", "zh-CN").slice(0, 2).sort(), ["cardTheme", "theme"]);
  assert.ok(found("mcp").includes("cardMcp") && found("mcp").includes("mcpHeaders"), "every server field is found");
  assert.ok(found("权限", "zh-CN").includes("cardRules"), "the rules card is found by what it is");
  // A field whose own name says little is listed with the card it is on, so "名称" is someone's.
  const serverField = commands("zh-CN").find((item) => item.key === "mcpName");
  assert.equal(serverField?.label, `${SETTINGS_STRINGS["zh-CN"].cardMcp} · ${SETTINGS_STRINGS["zh-CN"].mcpName}`);
  assert.equal(commands("en").find((item) => item.key === "hooksCommand")?.label,
    `${SETTINGS_STRINGS.en.hooksMine} · ${SETTINGS_STRINGS.en.hooksCommand}`);
});

test("a query that names a page lists that page's settings, each grouped under the page", () => {
  const items = searchCommands(commands("zh-CN"), "终端");
  assert.ok(items.length > 0);
  const terminalItems = items.filter((item) => item.page === "terminal");
  assert.ok(terminalItems.length > 0, "a query naming the Terminal page lists that page");
  assert.ok(terminalItems.every((item) => item.group === SETTINGS_STRINGS["zh-CN"].pageTerminal), "the group is the page's name");
  assert.ok(items.every((item) => item.page === "terminal" || item.key === "terminalFont"),
    "the appearance page's terminal font is the only other setting naming the terminal");
  assert.ok(terminalItems.slice(0, 2).every((item) => item.key === "cardTerminalShell" || item.key === "terminalShell"),
    "the settings that carry the word come first");
});

test("an empty query lists every setting and an unknown one lists nothing", () => {
  assert.equal(found("").length, SETTINGS_ENTRIES.length);
  assert.deepEqual(found("zzzz-no-such-setting"), []);
});

test("model settings carry the inner tab they live on, so a search result can open it", () => {
  const byKey = new Map(SETTINGS_ENTRIES.filter((entry) => entry.page === "models").map((entry) => [entry.key, entry]));
  assert.equal(byKey.get("defaultModel")?.tab, "default");
  assert.equal(byKey.get("providersImport")?.tab, "providers");
  assert.equal(byKey.get("reviewModel")?.tab, "review");
  const commandsInEnglish = settingsCommands((key) => SETTINGS_STRINGS.en[key] ?? key);
  assert.equal(commandsInEnglish.find((item) => item.key === "reviewModel")?.tab, "review");
  for (const entry of SETTINGS_ENTRIES) {
    if (entry.tab !== undefined) assert.ok(["default", "providers", "review"].includes(entry.tab), `${entry.key}: unknown tab`);
  }
});

test("a nested setting searches by its own label and by the card that disambiguates it", () => {
  assert.deepEqual(settingTitles({ label: "Name", within: "MCP servers" }), ["MCP servers · Name", "Name"]);
  assert.deepEqual(settingTitles({ label: "Default model" }), ["Default model"]);
});
