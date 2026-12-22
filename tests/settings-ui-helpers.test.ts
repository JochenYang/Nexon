import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { handleTabListKeyDown } from "../desktop/renderer/src/lib/tabs-keyboard.js";
import { initialPickerProviderId } from "../desktop/renderer/src/lib/model-picker-choice.js";
import { flashSettingRow, settingTitles } from "../desktop/renderer/src/settings/locate.js";

const RENDERER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "desktop", "renderer", "src");

/** A minimal stand-in for one tab in the tablist DOM the keyboard handler walks. */
interface FakeTab {
  name: string;
  selected: boolean;
  focused: boolean;
  clicked: boolean;
  getAttribute: (key: string) => string | null;
  hasAttribute: (key: string) => boolean;
  closest: (selector: string) => FakeTab | null;
  focus: () => void;
  click: () => void;
  getRect: () => { length: number };
}

/** A minimal stand-in for the tablist DOM the keyboard handler walks. */
function fakeTabList() {
  const doc = { activeElement: null as unknown };
  const list = {} as { querySelectorAll: (selector: string) => FakeTab[] };
  const tabs = ["default", "providers", "review"].map((name, index) => {
    const tab: FakeTab = {
      name,
      selected: index === 0,
      focused: false,
      clicked: false,
      getAttribute: (key: string) => (key === "aria-selected" ? String(tab.selected) : null),
      hasAttribute: () => false,
      closest: (selector: string) => (selector === '[role="tablist"]' ? (list as unknown as FakeTab) : null),
      focus: () => { tab.focused = true; doc.activeElement = tab; },
      click: () => { tab.clicked = true; },
      getRect: () => ({ length: 1 }),
    };
    return tab;
  });
  list.querySelectorAll = (selector: string) => (selector === '[role="tab"]' ? tabs : []);
  (globalThis as unknown as { document: typeof doc }).document = doc;
  return { list, tabs, doc };
}

test("tablist keyboard: arrows, Home and End move focus and click the next enabled tab", () => {
  const { list, tabs, doc } = fakeTabList();
  let prevented = 0;
  const event = (key: string) => ({
    key,
    currentTarget: list,
    preventDefault: () => { prevented += 1; },
  }) as unknown as Parameters<typeof handleTabListKeyDown>[0];

  handleTabListKeyDown(event("ArrowRight"));
  assert.equal(tabs[1]?.clicked, true, "ArrowRight selects the next tab");
  assert.equal(tabs[1]?.focused, true, "and moves focus to it");
  assert.equal(prevented, 1);

  doc.activeElement = tabs[1];
  handleTabListKeyDown(event("End"));
  assert.equal(tabs[2]?.clicked, true, "End selects the last tab");
  handleTabListKeyDown(event("ArrowRight"));
  assert.equal(tabs[0]?.clicked, true, "ArrowRight wraps around");
  handleTabListKeyDown(event("Home"));
  assert.equal(tabs[0]?.focused, true, "Home focuses the first tab");
});

test("tablist keyboard: other keys are left alone", () => {
  const { list, tabs } = fakeTabList();
  let prevented = 0;
  const event = {
    key: "Enter",
    currentTarget: list,
    preventDefault: () => { prevented += 1; },
  } as unknown as Parameters<typeof handleTabListKeyDown>[0];
  handleTabListKeyDown(event);
  assert.equal(prevented, 0);
  assert.equal(tabs.some((tab) => tab.clicked), false);
});

test("settings locate: a row with a card context tries the specific title before the bare label", () => {
  assert.deepEqual(settingTitles({ label: "模型", within: "提供方" }), ["提供方 · 模型", "模型"]);
  assert.deepEqual(settingTitles({ label: " 模型  " }), ["模型"]);
});

test("settings locate: the highlight outlines the row with a CSS variable the theme actually defines", () => {
  const css = fs.readFileSync(path.join(RENDERER, "index.css"), "utf8");
  const element = {
    style: {} as Record<string, string>,
    attrs: new Map<string, string>(),
    setAttribute(name: string, value: string) { element.attrs.set(name, value); },
    removeAttribute(name: string) { element.attrs.delete(name); },
  };
  const timers: Array<() => void> = [];
  const fakeWindow = {
    setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
  };
  const previousWindow = (globalThis as unknown as { window?: unknown }).window;
  (globalThis as unknown as { window: unknown }).window = fakeWindow;
  try {
    const handle = flashSettingRow(element as unknown as HTMLElement, 10);
    assert.equal(element.attrs.get("data-settings-located"), "true");
    assert.ok(element.style.outline && element.style.outline.includes("solid"), "an outline is set");
    for (const match of `${element.style.outline} ${element.style.backgroundColor ?? ""}`.matchAll(/var\((--[A-Za-z0-9-]+)\)/g)) {
      const variable = match[1] ?? "";
      assert.ok(
        new RegExp(`${variable}\\s*:`).test(css),
        `${variable} is used by the highlight but never defined in index.css`,
      );
    }
    assert.ok(element.style.backgroundColor?.includes("var(--"), "the row also gets a tinted background");
    assert.equal(timers.length, 1, "the outline is removed on a timer");
    handle.cancel();
    assert.equal(element.attrs.has("data-settings-located"), false, "cancel clears the marker");
    assert.equal(element.style.outline, "", "cancel restores the outline");
    assert.equal(element.style.backgroundColor, "", "cancel restores the background");
  } finally {
    if (previousWindow === undefined) delete (globalThis as unknown as { window?: unknown }).window;
    else (globalThis as unknown as { window: unknown }).window = previousWindow;
  }
});

test("model picker opens on the conversation's own provider before the saved default", () => {
  const ids = ["little-jochen", "chatgpt"];
  assert.equal(initialPickerProviderId({
    sessionProviderId: "chatgpt",
    savedProviderId: "little-jochen",
    providerIds: ids,
    defaultProviderId: "little-jochen",
  }), "chatgpt");
  assert.equal(initialPickerProviderId({
    savedProviderId: "little-jochen",
    providerIds: ids,
    defaultProviderId: "little-jochen",
  }), "little-jochen");
  // A conversation whose provider is no longer listed falls back to the default row.
  assert.equal(initialPickerProviderId({
    sessionProviderId: "gone",
    savedProviderId: "little-jochen",
    providerIds: ids,
    defaultProviderId: "little-jochen",
  }), "little-jochen");
});
