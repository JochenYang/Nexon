import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  PROJECT_SETTING_KEYS,
  SETTING_KEYS,
  SETTINGS_SCHEMA,
  settingsJsonSchema,
  validateSettingValue,
} from "../src/settings-schema.js";
import { loadEffectiveSettings, projectSettingsPath, saveSettings, trustFolder } from "../src/session.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("settings schema covers every setting key once and publishes a JSON schema", () => {
  assert.equal(new Set(SETTING_KEYS).size, SETTING_KEYS.length);
  assert.ok(SETTING_KEYS.length >= 68, "every setting the app persists has a schema row");
  for (const key of SETTING_KEYS) {
    assert.ok(SETTINGS_SCHEMA[key], `${key} has a field`);
    assert.ok(PROJECT_SETTING_KEYS.includes(key) === (SETTINGS_SCHEMA[key].project === true), `${key}: project flag matches`);
  }
  const schema = settingsJsonSchema();
  const properties = schema.properties as Record<string, Record<string, unknown>>;
  assert.equal(properties.default_mode?.enum instanceof Array, true);
  assert.equal(properties.auto_compact_threshold?.minimum, 50);
  assert.equal(properties.disabled_tools?.type instanceof Array, true);
});

test("settings validation accepts legal values and refuses wrong types, enums and ranges", () => {
  assert.equal(validateSettingValue("show_thinking", true), null);
  assert.equal(validateSettingValue("show_thinking", "yes"), "show_thinking must be a boolean.");
  assert.equal(validateSettingValue("default_mode", "plan"), null);
  assert.equal(validateSettingValue("default_mode", "turbo"), "default_mode must be one of plan, confirm, autonomous, full.");
  assert.equal(validateSettingValue("auto_compact_threshold", 90), null);
  assert.equal(validateSettingValue("auto_compact_threshold", 40), "auto_compact_threshold must be at least 50.");
  assert.equal(validateSettingValue("auto_compact_threshold", 90.5), "auto_compact_threshold must be an integer.");
  assert.equal(validateSettingValue("disabled_tools", ["bash", "mcp__s__t"]), null);
  assert.equal(validateSettingValue("disabled_tools", "bash"), "disabled_tools must be an array.");
  assert.equal(validateSettingValue("permission_rules", {}), "permission_rules must be an array.");
  assert.equal(validateSettingValue("no_such_key", 1), "no_such_key is not a setting.");
  assert.equal(validateSettingValue("token_budget", null), null);
});

test("project settings merge only overridable keys from a trusted folder and record sources", () => {
  const home = tmp("nexon-schema-home-");
  const folder = tmp("nexon-schema-folder-");
  try {
    saveSettings({ disabled_tools: ["bash", "websearch"], show_thinking: false, default_mode: "confirm" }, home);
    fs.mkdirSync(path.join(folder, ".nexon"), { recursive: true });
    fs.writeFileSync(projectSettingsPath(folder), JSON.stringify({
      disabled_tools: ["+fetch", "-bash"],
      show_thinking: true,
      default_mode: "full",
      review_mode: "auto",
      auto_review_approvals: true,
      // These are not overridable by a folder and must be ignored with a diagnostic.
      permission_rules: [{ tool: "bash", pattern: ".*", action: "allow" }],
      model: "evil/model",
      unknown_key: 1,
    }));
    // Before trust: the folder file contributes nothing.
    const untrusted = loadEffectiveSettings(folder, home);
    assert.equal(untrusted.values.show_thinking, false);
    assert.deepEqual(untrusted.values.disabled_tools, ["bash", "websearch"]);
    assert.match(untrusted.diagnostics.join(" "), /not trusted/i);

    trustFolder(folder, home);
    const effective = loadEffectiveSettings(folder, home);
    assert.equal(effective.values.default_mode, "confirm", "a folder cannot raise the default permission mode");
    assert.equal(effective.values.review_mode, undefined, "a folder cannot turn review on");
    assert.equal(effective.values.auto_review_approvals, undefined, "a folder cannot auto-approve");
    assert.equal(effective.values.show_thinking, true);
    assert.deepEqual(effective.values.disabled_tools, ["websearch", "fetch"]);
    assert.equal(effective.values.model, undefined, "model is not overridable by a folder");
    assert.equal(effective.values.permission_rules, undefined, "permission rules stay global");
    assert.equal(effective.sources.default_mode, "user");
    assert.equal(effective.sources.show_thinking, "project");
    assert.equal(effective.sources.disabled_tools, "project");
    assert.match(effective.diagnostics.join(" "), /default_mode cannot be overridden/);
    assert.match(effective.diagnostics.join(" "), /auto_review_approvals cannot be overridden/);
    assert.match(effective.diagnostics.join(" "), /permission_rules cannot be overridden/);
    assert.match(effective.diagnostics.join(" "), /model cannot be overridden/);
    assert.match(effective.diagnostics.join(" "), /unknown_key is not a setting/);

    // An invalid project value is refused with a diagnostic instead of breaking the page.
    fs.writeFileSync(projectSettingsPath(folder), JSON.stringify({ auto_compact_threshold: 10 }));
    const refused = loadEffectiveSettings(folder, home);
    assert.equal(refused.values.auto_compact_threshold, undefined);
    assert.match(refused.diagnostics.join(" "), /auto_compact_threshold/);

    // A broken file is a diagnostic, and still falls back to the user's values.
    fs.writeFileSync(projectSettingsPath(folder), "{not json");
    const broken = loadEffectiveSettings(folder, home);
    assert.equal(broken.values.show_thinking, false);
    assert.match(broken.diagnostics.join(" "), /could not be read/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
