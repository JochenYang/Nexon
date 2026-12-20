import assert from "node:assert/strict";
import { test } from "node:test";

import { megabytesText, parseMegabytes } from "../desktop/renderer/src/settings/byte-units.js";

test("byte limits are shown in whole megabytes", () => {
  assert.equal(megabytesText(20 * 1024 * 1024), "20");
  assert.equal(megabytesText(32 * 1024 * 1024), "32");
  assert.equal(megabytesText(1.5 * 1024 * 1024), "1.5");
  assert.equal(megabytesText(512 * 1024), "0.5");
});

test("megabyte text converts back to bytes", () => {
  assert.equal(parseMegabytes("20"), 20 * 1024 * 1024);
  assert.equal(parseMegabytes("32"), 32 * 1024 * 1024);
  assert.equal(parseMegabytes("1.5"), 1.5 * 1024 * 1024);
  assert.equal(parseMegabytes("0.5"), 512 * 1024);
  assert.equal(megabytesText(parseMegabytes("1.25") ?? 0), "1.25");
});

test("text that is not a positive amount is refused", () => {
  for (const bad of ["", "0", "0.0", "-1", "abc", "20 MB", "1e3", "1,5", "NaN", "Infinity", "0.0000001"]) {
    assert.ok(Number.isNaN(parseMegabytes(bad)), bad);
  }
});
