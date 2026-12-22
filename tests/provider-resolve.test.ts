import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { loadConfig, loadHomeConfig } from "../src/config.js";
import { resolveProvider } from "../src/providers/resolve.js";
import { getProvider, saveProvider, setKey, unreadableProviderIds } from "../src/providers/store.js";

function tmpHome(prefix = "nexon-resolve-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("a fresh home has no model or endpoint until a provider or config names one", () => {
  const home = tmpHome();
  const cfg = loadConfig();
  // Nothing from a development or test gateway is baked into the shipped defaults.
  assert.equal(cfg.model, "");
  assert.equal(cfg.apiBase, "");
  assert.equal(cfg.apiKeyEnv, "");

  const fresh = resolveProvider({ home, env: { HERMES_MAGPIE_API_KEY: "legacy-key-123" } });
  assert.equal(fresh.providerId, null);
  assert.equal(fresh.protocol, "openai-chat");
  assert.equal(fresh.apiBase, "");
  assert.equal(fresh.model, "");
  assert.equal(fresh.apiKey, null);
  assert.equal(fresh.keySource, "none");

  // A legacy caller supplies its own endpoint and model explicitly.
  const legacy = resolveProvider({
    home,
    env: {},
    fallback: { apiBase: "https://legacy.example.test/v1", model: "legacy/model" },
  });
  assert.equal(legacy.providerId, null);
  assert.equal(legacy.apiBase, "https://legacy.example.test/v1");
  assert.equal(legacy.model, "legacy/model");

  // An explicit model still wins, matching the legacy caller contract.
  const override = resolveProvider({ home, env: {}, model: "explicit/model" });
  assert.equal(override.model, "explicit/model");
});

test("resolving a profile reads its stored key without a permission check", () => {
  const home = tmpHome();
  const saved = saveProvider(home, {
    name: "Direct Key",
    protocol: "openai-chat",
    apiBase: "https://direct.example.test/v1",
    defaultModel: "direct-model",
  });
  setKey(home, saved.id, "sk-direct-secret-123456789");

  const started = Date.now();
  const resolved = resolveProvider({ home, env: {}, providerId: saved.id });
  assert.ok(Date.now() - started < 1000, "reading the key is a file read, not a shell check");
  assert.equal(resolved.apiKey, "sk-direct-secret-123456789");
  assert.equal(resolved.keySource, "store");
  assert.equal(resolved.model, "direct-model");
});

test("a configured provider supplies its base, model and stored key", () => {
  const home = tmpHome();
  const saved = saveProvider(home, {
    name: "My Anthropic",
    protocol: "anthropic",
    apiBase: "https://api.anthropic.com/v1",
    models: ["claude-a", "claude-b"],
    defaultModel: "claude-b",
  });
  const secret = "sk-ant-resolved-123456789";
  setKey(home, saved.id, secret);

  const explicit = resolveProvider({ home, env: {}, providerId: saved.id });
  assert.equal(explicit.providerId, saved.id);
  assert.equal(explicit.protocol, "anthropic");
  assert.equal(explicit.apiBase, "https://api.anthropic.com/v1");
  assert.equal(explicit.model, "claude-b");
  assert.equal(explicit.apiKey, secret);
  assert.equal(explicit.keySource, "store");

  // No id: the only provider is the default.
  const implicit = resolveProvider({ home, env: {} });
  assert.equal(implicit.providerId, saved.id);
  assert.equal(implicit.apiKey, secret);

  // The explicit model override wins over defaultModel.
  const overridden = resolveProvider({ home, env: {}, providerId: saved.id, model: "claude-c" });
  assert.equal(overridden.model, "claude-c");
});

test("a pinned provider is the default; otherwise the first stored one is", () => {
  const home = tmpHome();
  const first = saveProvider(home, {
    name: "First",
    protocol: "openai-chat",
    apiBase: "https://first.example.test/v1",
    defaultModel: "first-model",
  });
  const second = saveProvider(home, {
    name: "Second",
    protocol: "openai-chat",
    apiBase: "https://second.example.test/v1",
    defaultModel: "second-model",
  });

  assert.equal(resolveProvider({ home, env: {} }).providerId, first.id);

  saveProvider(home, { ...second, pinned: true });
  assert.equal(resolveProvider({ home, env: {} }).providerId, second.id);
});

test("a provider with no key resolves apiKey null and keySource none instead of throwing", () => {
  const home = tmpHome();
  const saved = saveProvider(home, {
    name: "Keyless",
    protocol: "openai-chat",
    apiBase: "https://keyless.example.test/v1",
    defaultModel: "keyless-model",
  });

  const resolved = resolveProvider({ home, env: { HERMES_MAGPIE_API_KEY: "must-not-leak" } });
  assert.equal(resolved.providerId, saved.id);
  assert.equal(resolved.apiKey, null);
  assert.equal(resolved.keySource, "none");
  assert.equal(resolved.model, "keyless-model");
});

test("env:NAME providers resolve from the provided environment at call time", () => {
  const home = tmpHome();
  const saved = saveProvider(home, {
    name: "Env Provider",
    protocol: "openai-chat",
    apiBase: "https://env.example.test/v1",
    keyRef: "env:NEXON_RESOLVE_TEST_KEY",
    confirmKeyRedirect: true,
    defaultModel: "env-model",
  });

  const present = resolveProvider({ home, env: { NEXON_RESOLVE_TEST_KEY: "env-key-abc" } });
  assert.equal(present.providerId, saved.id);
  assert.equal(present.apiKey, "env-key-abc");
  assert.equal(present.keySource, "env");

  const absent = resolveProvider({ home, env: {} });
  assert.equal(absent.apiKey, null);
  assert.equal(absent.keySource, "none");
});

test("an explicit unknown providerId resolves as not configured, never borrowing a key", () => {
  const home = tmpHome();
  const saved = saveProvider(home, {
    name: "Default Provider",
    protocol: "openai-chat",
    apiBase: "https://default.example.test/v1",
    defaultModel: "default-model",
  });
  setKey(home, saved.id, "sk-should-never-leak-123456");

  const cfg = loadConfig();
  const resolved = resolveProvider({
    home,
    env: { HERMES_MAGPIE_API_KEY: "legacy-key-that-must-not-leak" },
    providerId: "does-not-exist",
  });
  assert.equal(resolved.providerId, null);
  assert.equal(resolved.apiKey, null);
  assert.equal(resolved.keySource, "none");
  assert.equal(resolved.apiBase, cfg.apiBase);
  assert.equal(resolved.model, cfg.model);
});

test("a providers file whose rows cannot be read never falls back to the default gateway", () => {
  const home = tmpHome();
  // A typo'd protocol: the row names itself, so it is a provider the user meant to use.
  fs.writeFileSync(
    path.join(home, "providers.json"),
    JSON.stringify({
      version: 1,
      providers: [{ id: "broken", name: "Broken", protocol: "openai-completions", apiBase: "https://x.example.test/v1" }],
    }),
    "utf8",
  );
  const env = { HERMES_MAGPIE_API_KEY: "legacy-key-that-must-not-be-used" };
  // Nothing readable is left, and the named row is unreadable: both refuse instead of sending the
  // prompt to the framework's default gateway with its environment key.
  assert.throws(() => resolveProvider({ home, env }), /No readable provider/);
  assert.throws(() => resolveProvider({ home, env, providerId: "broken" }), /cannot be read/);
  // An id that is simply gone is still "not configured", with no key.
  const gone = resolveProvider({ home, env, providerId: "never-existed" });
  assert.equal(gone.apiKey, null);
  assert.equal(gone.keySource, "none");
});

test("a corrupt row without an id is unreadable and never falls back to the default gateway", () => {
  const home = tmpHome();
  fs.writeFileSync(
    path.join(home, "providers.json"),
    JSON.stringify({
      version: 1,
      providers: [{
        name: "NoId",
        protocol: "openai-completions", // typo'd protocol, and no id to identify the row
        apiBase: "https://x.example.test/v1",
      }],
    }),
    "utf8",
  );
  const unreadable = unreadableProviderIds(home);
  assert.ok(unreadable.length > 0, "an id-less malformed row must not disappear");
  assert.match(unreadable[0], /^row#0$/);
  assert.throws(
    () => resolveProvider({ home, env: { HERMES_MAGPIE_API_KEY: "legacy-key-that-must-not-be-used" } }),
    /No readable provider/,
  );
});

test("disabled providers are skipped by default, and an explicit disabled id throws", () => {
  const home = tmpHome();
  const legacyEnv = { HERMES_MAGPIE_API_KEY: "legacy-key-that-must-not-be-used" };
  const first = saveProvider(home, {
    name: "Disabled First",
    protocol: "openai-chat",
    apiBase: "https://first.example.test/v1",
    defaultModel: "first-model",
    enabled: false,
  });
  const second = saveProvider(home, {
    name: "Enabled Second",
    protocol: "openai-chat",
    apiBase: "https://second.example.test/v1",
    defaultModel: "second-model",
  });
  assert.equal(resolveProvider({ home, env: {} }).providerId, second.id);

  // A pinned but disabled profile still loses to the next enabled one.
  saveProvider(home, { ...getProvider(home, first.id)!, pinned: true });
  assert.equal(resolveProvider({ home, env: {} }).providerId, second.id);

  // An explicit id pointing at a disabled profile never falls back to another one.
  assert.throws(
    () => resolveProvider({ home, env: legacyEnv, providerId: first.id }),
    /Provider ".*" is disabled; enable it or pick another provider\./,
  );

  // Every profile disabled: refuse instead of using the legacy gateway and its env key.
  saveProvider(home, { ...getProvider(home, second.id)!, enabled: false });
  assert.throws(() => resolveProvider({ home, env: legacyEnv }), /All providers .* are disabled/);
});

test("model selection skips disabled entries and reports a disabled explicit model", () => {
  const home = tmpHome();
  const saved = saveProvider(home, {
    name: "Model Flags",
    protocol: "openai-chat",
    apiBase: "https://models.example.test/v1",
    models: [
      { id: "off-model", enabled: false },
      { id: "on-model", contextWindow: 128000 },
    ],
  });

  const implicit = resolveProvider({ home, env: {} });
  assert.equal(implicit.model, "on-model");
  assert.equal(implicit.contextWindow, 128000);

  assert.throws(
    () => resolveProvider({ home, env: {}, providerId: saved.id, model: "off-model" }),
    /Model "off-model" is disabled for provider ".*"; enable it or pick another model\./,
  );

  // defaultModel wins over the first enabled entry, matching the documented order.
  saveProvider(home, { ...getProvider(home, saved.id)!, defaultModel: "on-model" });
  assert.equal(resolveProvider({ home, env: {} }).model, "on-model");

  // A model without a context window leaves the field absent.
  const plain = saveProvider(home, {
    name: "No Window",
    protocol: "openai-chat",
    apiBase: "https://nowindow.example.test/v1",
    models: ["plain-model"],
  });
  saveProvider(home, { ...getProvider(home, saved.id)!, enabled: false });
  const resolved = resolveProvider({ home, env: {}, providerId: plain.id });
  assert.equal(resolved.model, "plain-model");
  assert.equal(resolved.contextWindow, undefined);
});

test("a valid providers file still parses and resolves", () => {
  const home = tmpHome();
  const saved = saveProvider(home, {
    name: "Still Good",
    protocol: "openai-chat",
    apiBase: "https://good.example.test/v1",
    defaultModel: "good-model",
  });
  assert.deepEqual(unreadableProviderIds(home), []);
  const resolved = resolveProvider({ home, env: {} });
  assert.equal(resolved.providerId, saved.id);
  assert.equal(resolved.model, "good-model");
});

test("a home config with model:null does not carry the framework default model", () => {
  const home = tmpHome();
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ model: null }), "utf8");
  const override = loadHomeConfig(home);
  assert.equal("model" in override, false, "a null model is absent, not the default");

  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ model: "my/model", apiBase: "https://x.example.test/v1" }), "utf8");
  const valid = loadHomeConfig(home);
  assert.equal(valid.model, "my/model");
  assert.equal(valid.apiBase, "https://x.example.test/v1");
});

test("preferDefaultModel: profile default, then settings model, then the first enabled entry", () => {
  const home = tmpHome();
  const saved = saveProvider(home, {
    name: "New Session Model",
    protocol: "openai-chat",
    apiBase: "https://new-session.example.test/v1",
    models: [{ id: "provider-default" }, { id: "other-model" }],
    defaultModel: "provider-default",
  });

  // 1. The profile's own default wins over a saved settings model.
  assert.equal(
    resolveProvider({ home, env: {}, providerId: saved.id, model: "settings/model", preferDefaultModel: true }).model,
    "provider-default",
  );

  // 2. No default model: the saved settings model is next.
  saveProvider(home, { ...getProvider(home, saved.id)!, defaultModel: null });
  assert.equal(
    resolveProvider({ home, env: {}, providerId: saved.id, model: "settings/model", preferDefaultModel: true }).model,
    "settings/model",
  );

  // 3. Neither: the first enabled model of the profile.
  assert.equal(
    resolveProvider({ home, env: {}, providerId: saved.id, preferDefaultModel: true }).model,
    "provider-default",
  );

  // A default model the profile disabled is skipped in favour of the saved model.
  saveProvider(home, {
    ...getProvider(home, saved.id)!,
    models: [{ id: "off-model", enabled: false }, { id: "on-model" }],
    defaultModel: "off-model",
  });
  assert.equal(
    resolveProvider({ home, env: {}, providerId: saved.id, model: "settings/model", preferDefaultModel: true }).model,
    "settings/model",
  );

  // With no profiles the legacy path is unchanged, even when the flag is set.
  const empty = tmpHome();
  const legacy = resolveProvider({ home: empty, env: {}, model: "legacy/model", preferDefaultModel: true });
  assert.equal(legacy.providerId, null);
  assert.equal(legacy.model, "legacy/model");
  assert.equal(
    resolveProvider({ home: empty, env: {}, preferDefaultModel: true }).model,
    loadConfig().model,
  );
});

test("a disabled defaultModel is never requested, with or without preferDefaultModel", () => {
  const home = tmpHome();
  const saved = saveProvider(home, {
    name: "Disabled Default",
    protocol: "openai-chat",
    apiBase: "https://disabled-default.example.test/v1",
    models: [{ id: "off-model", enabled: false }, { id: "on-model" }],
    defaultModel: "off-model",
  });

  // No explicit model: the old final branch returned the disabled default; both callers must skip it.
  assert.equal(
    resolveProvider({ home, env: {}, providerId: saved.id, preferDefaultModel: true }).model,
    "on-model",
  );
  assert.equal(
    resolveProvider({ home, env: {}, providerId: saved.id, preferDefaultModel: false }).model,
    "on-model",
  );
  // An explicit request for an enabled model still wins, and a disabled one is still refused.
  assert.equal(
    resolveProvider({ home, env: {}, providerId: saved.id, model: "on-model", preferDefaultModel: true }).model,
    "on-model",
  );
  assert.throws(
    () => resolveProvider({ home, env: {}, providerId: saved.id, model: "off-model" }),
    /Model "off-model" is disabled/,
  );
});

