import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  MAX_SEARCH_ENGINE_KEYS,
  addSearchEngineKey,
  deleteSearchEngineKey,
  describeSearchEngineKeys,
  readSearchEngineKeys,
  readSearchKey,
  setSearchKey,
} from "../src/providers/store.js";

/** The multi-key store: append, dedupe, cap, mask, delete exactly one, keep the endpoint key. */

function tmpHome(prefix = "nexon-websearch-store-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

test("an engine holds up to ten distinct keys, and the page sees only masks", () => {
  const home = tmpHome();
  try {
    const added = [];
    for (let index = 0; index < MAX_SEARCH_ENGINE_KEYS; index += 1) {
      added.push(addSearchEngineKey(home, "anysearch", `sk-engine-key-${index.toString().padStart(2, "0")}-0123456789`));
    }
    const keys = readSearchEngineKeys(home, "anysearch");
    assert.equal(keys.length, MAX_SEARCH_ENGINE_KEYS);
    assert.equal(new Set(keys.map((entry) => entry.id)).size, MAX_SEARCH_ENGINE_KEYS, "every id is distinct");
    assert.equal(keys.some((entry) => entry.id === "default"), false, "new keys do not reuse the legacy id");
    for (const entry of added) {
      assert.equal("key" in entry, false, "the add answer names the entry and never carries the key");
    }

    const described = describeSearchEngineKeys(home, "anysearch");
    assert.equal(described.length, MAX_SEARCH_ENGINE_KEYS);
    for (const entry of described) {
      assert.ok(entry.masked.length > 0);
      assert.equal(entry.masked.includes("sk-engine-key"), false, "the mask never carries the key");
    }

    assert.throws(
      () => addSearchEngineKey(home, "anysearch", "sk-eleventh-0123456789"),
      /already has 10 keys|remove one/i,
    );
    assert.throws(
      () => addSearchEngineKey(home, "anysearch", "sk-engine-key-00-0123456789"),
      /already stored/i,
    );
    assert.throws(() => addSearchEngineKey(home, "anysearch", "   "), /empty/i);
    assert.throws(() => addSearchEngineKey(home, "anysearch", "bad\nkey"), /control characters/i);
  } finally {
    cleanup(home);
  }
});

test("deleting one key leaves the others, and the endpoint key is untouched", () => {
  const home = tmpHome();
  try {
    setSearchKey(home, "sk-endpoint-0123456789abcdef");
    const first = addSearchEngineKey(home, "exa", "sk-exa-one-0123456789abcdef");
    addSearchEngineKey(home, "exa", "sk-exa-two-0123456789abcdef");
    addSearchEngineKey(home, "parallel", "sk-parallel-0123456789abcdef");

    assert.equal(deleteSearchEngineKey(home, "exa", first.id), true);
    const remaining = readSearchEngineKeys(home, "exa");
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].key, "sk-exa-two-0123456789abcdef");
    assert.equal(readSearchEngineKeys(home, "parallel").length, 1, "another engine is untouched");
    assert.equal(readSearchKey(home), "sk-endpoint-0123456789abcdef", "the endpoint key is a different entry");

    assert.equal(deleteSearchEngineKey(home, "exa", first.id), false, "a second delete finds nothing");
    assert.equal(deleteSearchEngineKey(home, "exa", "deadbeefdeadbeef"), false, "an unknown id finds nothing");
    assert.throws(() => deleteSearchEngineKey(home, "exa", "not a key id"), /not valid/);
    assert.throws(() => deleteSearchEngineKey(home, "nope" as never, first.id), /Unknown search engine/);
  } finally {
    cleanup(home);
  }
});
