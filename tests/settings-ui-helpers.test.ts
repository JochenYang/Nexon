import assert from "node:assert/strict";
import { test } from "node:test";

import { handleTabListKeyDown } from "../desktop/renderer/src/lib/tabs-keyboard.js";
import { settingTitles } from "../desktop/renderer/src/settings/locate.js";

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
