import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  CONFIG_CATALOG,
  ConfigValidationError,
  configCatalog,
  configDefaults,
  loadConfig,
  loadHomeConfig,
  validateConfig,
} from "../src/config.js";

function tempDir(prefix = "nexon-config-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function expectValidationError(fn: () => unknown, fields: string[]): ConfigValidationError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ConfigValidationError, `expected ConfigValidationError, got ${String(err)}`);
    for (const field of fields) {
      assert.ok(
        err.issues.some((issue) => issue.field === field),
        `missing issue for ${field}: ${JSON.stringify(err.issues)}`,
      );
      const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.match(err.message, new RegExp(escaped));
    }
    return err;
  }
  assert.fail("expected validation to throw");
}

test("config catalog and defaults are generated from one explicit field list", () => {
  const catalog = configCatalog();
  const keys = catalog.map((entry) => String(entry.key));
  const expected = [
    "model", "apiBase", "apiKeyEnv", "workdir", "bashTimeoutS", "toolOutputMaxChars",
    "contextWindow", "maxTurns", "maxCostUsd", "stallThreshold", "stallHardStop",
    "stallForceFinal", "stallFinalTimeoutMs", "recursionMaxDepth", "compactionEnabled",
    "compactionKeepRecent", "compactionMaxAttempts", "pricing", "reasoningEffort",
    "reasoningEfforts", "reasoningOff", "loopGuard",
  ];
  for (const key of expected) assert.ok(keys.includes(key), `catalog is missing ${key}`);
  assert.equal(new Set(keys).size, keys.length, "catalog keys are unique");
  assert.deepEqual(CONFIG_CATALOG.map((entry) => String(entry.key)), keys);

  const defaults = configDefaults();
  assert.deepEqual(loadConfig(), defaults, "loadConfig with no file resolves the same defaults");
  assert.equal(defaults.bashTimeoutS, 120);
  assert.equal(defaults.maxTurns, 0);
  assert.deepEqual(defaults.pricing, { input: 0, output: 0, cachedInput: 0 });

  for (const entry of catalog) {
    const record = defaults as unknown as Record<string, unknown>;
    if (entry.optional) {
      assert.equal(Object.prototype.hasOwnProperty.call(entry, "default"), false, `${String(entry.key)} has no default`);
      assert.equal(Object.prototype.hasOwnProperty.call(record, String(entry.key)), false);
    } else {
      assert.deepEqual(entry.default, record[String(entry.key)], `${String(entry.key)} catalog default`);
    }
  }
});

test("validateConfig merges defaults and normalizes a partial pricing object", () => {
  const cfg = validateConfig({
    model: "test/model",
    maxTurns: 4,
    maxCostUsd: null,
    pricing: { input: 1, output: 2 },
  });
  assert.equal(cfg.model, "test/model");
  assert.equal(cfg.maxTurns, 4);
  assert.equal(cfg.maxCostUsd, null);
  assert.equal(cfg.bashTimeoutS, 120);
  assert.deepEqual(cfg.pricing, { input: 1, output: 2, cachedInput: 0 });

  const full = validateConfig({
    bashTimeoutS: 30,
    reasoningEffort: "off",
    reasoningEfforts: ["low", "high"],
    reasoningOff: false,
    loopGuard: false,
  });
  assert.equal(full.bashTimeoutS, 30);
  assert.equal(full.reasoningEffort, "off");
  assert.deepEqual(full.reasoningEfforts, ["low", "high"]);
  assert.equal(full.reasoningOff, false);
  assert.equal(full.loopGuard, false);
});

test("validateConfig names unknown fields and every invalid field", () => {
  const unknown = expectValidationError(
    () => validateConfig({ modle: "typo", bashTimeoutS: 0 }),
    ["modle", "bashTimeoutS"],
  );
  assert.equal(unknown.issues.find((issue) => issue.field === "modle")?.message, "unknown field");
  assert.match(unknown.message, /bashTimeoutS/);

  expectValidationError(
    () => validateConfig({
      reasoningEffort: "turbo",
      reasoningEfforts: ["low", "extreme"],
      pricing: { input: -1, cachedInput: "free", extra: 3 },
      stallFinalTimeoutMs: 1.5,
      compactionMaxAttempts: 0,
    }),
    [
      "reasoningEffort", "reasoningEfforts[1]", "pricing.input",
      "pricing.cachedInput", "pricing.extra", "stallFinalTimeoutMs", "compactionMaxAttempts",
    ],
  );

  expectValidationError(() => validateConfig([]), ["config"]);
  expectValidationError(() => validateConfig({ workdir: "   " }), ["workdir"]);
});

test("strict file loading fails with field names while lenient loading stays compatible", () => {
  const dir = tempDir();
  try {
    const valid = path.join(dir, "valid.json");
    fs.writeFileSync(valid, JSON.stringify({ model: "ok", bashTimeoutS: 30, pricing: { input: 2 } }), "utf8");
    const loaded = loadConfig(valid, { strict: true });
    assert.equal(loaded.model, "ok");
    assert.equal(loaded.bashTimeoutS, 30);
    assert.deepEqual(loaded.pricing, { input: 2, output: 0, cachedInput: 0 });

    const unknown = path.join(dir, "unknown.json");
    fs.writeFileSync(unknown, JSON.stringify({ modle: "typo" }), "utf8");
    expectValidationError(() => loadConfig(unknown, { strict: true }), ["modle"]);
    assert.equal(loadConfig(unknown).model, "", "lenient loader ignores unknown keys");

    const wrongType = path.join(dir, "wrong-type.json");
    fs.writeFileSync(wrongType, JSON.stringify({ bashTimeoutS: "fast" }), "utf8");
    expectValidationError(() => loadConfig(wrongType, { strict: true }), ["bashTimeoutS"]);
    assert.equal(loadConfig(wrongType).bashTimeoutS, 120, "lenient loader falls back to the default");

    const negative = path.join(dir, "negative.json");
    fs.writeFileSync(negative, JSON.stringify({ bashTimeoutS: -5 }), "utf8");
    expectValidationError(() => loadConfig(negative, { strict: true }), ["bashTimeoutS"]);

    const malformed = path.join(dir, "malformed.json");
    fs.writeFileSync(malformed, "{", "utf8");
    assert.throws(
      () => loadConfig(malformed, { strict: true }),
      (err: unknown) => err instanceof ConfigValidationError && /malformed\.json/.test(err.message),
    );
    assert.equal(loadConfig(malformed).maxTurns, 0, "lenient loader keeps its fallback for bad JSON");

    const missing = path.join(dir, "missing.json");
    assert.throws(
      () => loadConfig(missing, { strict: true }),
      (err: unknown) => err instanceof ConfigValidationError && /not found/.test(err.message),
    );
  } finally {
    cleanup(dir);
  }
});

test("home config keeps its existing override behavior and supports strict validation", () => {
  const home = tempDir();
  try {
    const file = path.join(home, "config.json");
    fs.writeFileSync(file, JSON.stringify({
      model: null,
      reasoningEffort: "turbo",
      bashTimeoutS: 7,
      workdir: "/ignored",
    }), "utf8");
    const override = loadHomeConfig(home);
    assert.equal("model" in override, false, "a null model is absent, not the framework default");
    assert.equal(override.reasoningEffort, undefined, "an invalid effort is dropped");
    assert.equal(override.bashTimeoutS, 7);
    assert.equal("workdir" in override, false, "home config never supplies workdir");
    assert.equal(override.loopGuard, true);

    fs.writeFileSync(file, JSON.stringify({ model: "home/model", bogus: true }), "utf8");
    expectValidationError(() => loadHomeConfig(home, { strict: true }), ["bogus"]);
    const lenient = loadHomeConfig(home);
    assert.equal(lenient.model, "home/model");
    assert.equal("bogus" in lenient, false);
    assert.equal(lenient.workdir, undefined);
  } finally {
    cleanup(home);
  }
});
