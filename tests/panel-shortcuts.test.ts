import assert from "node:assert/strict";
import { test } from "node:test";

import { panelAccelerator, panelIndexForKey } from "../desktop/renderer/src/panels/shortcuts";

test("panel shortcuts: the first nine positions take Alt+1..9 and the tenth takes Alt+0", () => {
  const keys = Array.from({ length: 10 }, (_unused, index) => panelAccelerator(index));
  assert.deepEqual(keys, ["Alt+1", "Alt+2", "Alt+3", "Alt+4", "Alt+5", "Alt+6", "Alt+7", "Alt+8", "Alt+9", "Alt+0"]);
  // Every shortcut is a key a keyboard has: "Alt+10" names one it does not.
  for (const accelerator of keys) assert.match(accelerator, /^Alt\+[0-9]$/);
});

test("panel shortcuts: each digit names one position, and the label and the key mean the same panel", () => {
  for (let index = 0; index < 10; index += 1) {
    assert.equal(panelIndexForKey((panelAccelerator(index) ?? "").slice("Alt+".length)), index);
  }
  for (const key of ["", "a", "10", " ", "①", "Alt", "01"]) {
    assert.equal(panelIndexForKey(key), null, JSON.stringify(key));
  }
});

test("panel shortcuts: a panel after the tenth has no key, so no list shows one for it", () => {
  // Ten digits are taken by the first ten panels. An eleventh written as "Alt+11" would be the
  // label of a key no keyboard has, so it has none.
  for (const index of [10, 11, 40]) assert.equal(panelAccelerator(index), null);
});
