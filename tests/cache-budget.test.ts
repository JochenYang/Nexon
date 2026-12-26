import assert from "node:assert/strict";
import { test } from "node:test";

import {
  dropSessionCaches,
  enforceCacheBudget,
  estimateStringBytes,
  parseTupleKey,
  pruneSessionCaches,
  registerSessionCachePruner,
  storeWithCacheBudget,
  type CachePruneMode,
} from "../desktop/renderer/src/lib/cache-budget.js";
import { collectSessionImages } from "../desktop/renderer/src/lib/session-images.js";

test("enforceCacheBudget evicts oldest entries by both count and byte budgets and ignores invalid bounds/sizes", () => {
  const map = new Map<string, string>();
  map.set("a", "1234");
  map.set("b", "5678");
  map.set("c", "9012");
  enforceCacheBudget(map, { maxEntries: 2 });
  assert.deepEqual([...map.keys()], ["b", "c"]);

  map.set("d", "abcd");
  map.set("e", "efgh");
  enforceCacheBudget(map, {
    maxEntries: 10,
    maxBytes: 8,
    measureBytes: (value) => value.length,
  });
  assert.deepEqual([...map.keys()], ["d", "e"]);

  // Negative or NaN estimators and bounds are ignored safely without wiping valid entries.
  enforceCacheBudget(map, {
    maxEntries: -5,
    maxBytes: -10,
    measureBytes: () => 4,
  });
  assert.deepEqual([...map.keys()], ["d", "e"]);
  enforceCacheBudget(map, {
    maxEntries: Number.NaN,
    maxBytes: 4,
    measureBytes: () => -10,
  });
  assert.deepEqual([...map.keys()], ["d", "e"]);
  enforceCacheBudget(map, {
    maxEntries: 10,
    maxBytes: 4,
    measureBytes: () => Number.NaN,
  });
  assert.deepEqual([...map.keys()], ["d", "e"]);

  // `maxBytes` without `measureBytes` leaves entries intact; `maxEntries: 0` clears them.
  enforceCacheBudget(map, { maxEntries: 10, maxBytes: 1 });
  assert.deepEqual([...map.keys()], ["d", "e"]);
  enforceCacheBudget(map, { maxEntries: 0 });
  assert.equal(map.size, 0);
});

test("storeWithCacheBudget rejects an oversized single entry without wiping existing cache", () => {
  const map = new Map<string, string>();
  assert.equal(storeWithCacheBudget(map, "ok-1", "abcd", {
    maxEntries: 10,
    maxBytes: 10,
    maxEntryBytes: 6,
    measureBytes: (value) => value.length,
  }), true);
  assert.equal(storeWithCacheBudget(map, "huge", "0123456789", {
    maxEntries: 10,
    maxBytes: 10,
    maxEntryBytes: 6,
    measureBytes: (value) => value.length,
  }), false);
  assert.deepEqual([...map.keys()], ["ok-1"]);
  assert.equal(estimateStringBytes("你好"), 4);
});

test("parseTupleKey decodes structured keys safely across separators and rejects invalid values", () => {
  const weirdCwd = "/tmp/a::b\u0000c";
  const key = JSON.stringify([weirdCwd, "s-10", "turn", "r:f1:t1"]);
  assert.deepEqual(parseTupleKey(key), [weirdCwd, "s-10", "turn", "r:f1:t1"]);
  assert.equal(parseTupleKey("not-json"), null);
  assert.equal(parseTupleKey('["ok", 42]'), null);
  assert.equal(parseTupleKey('{"a":"b"}'), null);
});

test("registerSessionCachePruner passes keepCwd and mode, isolates throwing pruners, and unregisters cleanly", () => {
  const seen: Array<[string | null, string | null | undefined, CachePruneMode | undefined]> = [];
  const offBad = registerSessionCachePruner(() => {
    throw new Error("boom");
  });
  const offGood = registerSessionCachePruner((target, keepCwd, mode) => {
    seen.push([target, keepCwd, mode]);
  });
  try {
    pruneSessionCaches("s-1", "/repo/a");
    dropSessionCaches("s-1");
    dropSessionCaches(null);
    offGood();
    pruneSessionCaches("s-2", "/repo/b");
    assert.deepEqual(seen, [
      ["s-1", "/repo/a", "keep"],
      ["s-1", null, "drop"],
    ]);
  } finally {
    offBad();
    offGood();
  }
});

test("collectSessionImages keeps unique fallback ids for id-less items, parses wrapped base64, and preserves dedup order", () => {
  const sharedDataUrl = "data:image/png;base64,iVBORw0K\nGgo=";
  const toolOne = { kind: "tool", target: "screen-1.png", image: sharedDataUrl };
  const toolTwo = { kind: "tool", target: "screen-2.png", image: "https://example.com/2.png" };
  const replyOne = { kind: "assistant", text: `![dup](${sharedDataUrl}) ![a](https://example.com/a.png)` };
  const replyTwo = { kind: "assistant", text: `![b](https://example.com/b.png)` };
  const first = collectSessionImages([toolOne, toolTwo, replyOne, replyTwo], [], "s-1");
  const second = collectSessionImages([toolOne, toolTwo, replyOne, replyTwo], [], "s-1");
  assert.equal(first.length, 4);
  assert.equal(new Set(first.map((row) => row.id)).size, 4, "all image ids must be unique even when items lack ids");
  assert.ok((first[0]?.bytes ?? 0) > 0, "line-wrapped base64 payload bytes are measured");
  assert.deepEqual(second, first);
  // Mutating the returned object must not corrupt cached entries on subsequent calls.
  first[0]!.alt = "mutated";
  const third = collectSessionImages([toolOne, toolTwo, replyOne, replyTwo], [], "s-1");
  assert.equal(third[0]?.alt, "screen-1.png");
});
