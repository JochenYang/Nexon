import assert from "node:assert/strict";
import { test } from "node:test";

import { buildRailGeometry, pickRailId } from "../desktop/renderer/src/lib/rail-geometry.js";

const geometry = buildRailGeometry([
  { id: "a", top: 100, height: 100 },
  { id: "b", top: 300, height: 200 },
  { id: "c", top: 600, height: 100 },
]);

test("rail geometry keeps targets sorted and derives centers", () => {
  assert.deepEqual(geometry.byTop, [
    { id: "a", top: 100, bottom: 200, center: 150 },
    { id: "b", top: 300, bottom: 500, center: 400 },
    { id: "c", top: 600, bottom: 700, center: 650 },
  ]);
  assert.deepEqual(buildRailGeometry([
    { id: "late", top: 200, height: 20 },
    { id: "early", top: 0, height: 20 },
  ]).byTop.map((entry) => entry.id), ["early", "late"]);
});

test("rail selection uses edges and the nearest center without scanning DOM", () => {
  const view = (top: number) => ({ top, height: 100, scrollHeight: 700, threshold: 56 });
  assert.equal(pickRailId(geometry, view(20)), "a");
  assert.equal(pickRailId(geometry, view(570)), "c");
  assert.equal(pickRailId(geometry, view(250)), "b");
  assert.equal(pickRailId(geometry, { ...view(250), threshold: 300 }), "a");
  assert.equal(pickRailId(buildRailGeometry([]), view(250)), "");
});

test("nearest lookup handles overlapping rows by sorting centers, not tops", () => {
  const nested = buildRailGeometry([
    { id: "assistant", top: 0, height: 1000 },
    { id: "steer", top: 400, height: 100 },
  ]);
  assert.deepEqual(nested.byTop.map((entry) => entry.id), ["assistant", "steer"]);
  assert.deepEqual(nested.byCenter.map((entry) => entry.id), ["steer", "assistant"]);
  // The nested message's center is nearest even though the outer row sorts first by top.
  assert.equal(pickRailId(nested, { top: 350, height: 200, scrollHeight: 1000, threshold: 0 }), "steer");
});

test("an exact center tie chooses the earlier message", () => {
  const tied = buildRailGeometry([
    { id: "first", top: 0, height: 100 },
    { id: "second", top: 100, height: 100 },
  ]);
  assert.equal(pickRailId(tied, { top: 50, height: 100, scrollHeight: 300, threshold: 0 }), "first");
});
