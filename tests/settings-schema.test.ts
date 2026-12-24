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
import { SessionStore } from "../src/session.js";
import { startServer } from "../src/server.js";
import { parseFoldStateText } from "../desktop/renderer/src/lib/sidebar-fold.js";

test("sidebar_fold persists in NEXON_HOME settings across service restarts on different ports, with validated input", async () => {
  const home = tmp("nexon-sidebar-home-");
  const work = tmp("nexon-sidebar-work-");
  try {
    const first = await startServer({ store: new SessionStore(home), mcp: false });
    const token1 = new URL(first.url).searchParams.get("token")!;
    const h1 = { Authorization: `Bearer ${token1}`, "Content-Type": "application/json" };
    try {
      // Bad shapes are refused and nothing is written.
      for (const bad of [{ collapsed: "not-an-array" }, { categories: { projects: "yes" } }, [1]]) {
        const res = await fetch(`${first.url.split("?")[0]}api/settings`, {
          method: "POST", headers: h1, body: JSON.stringify({ key: "sidebar_fold", value: bad }),
        });
        assert.equal(res.status, 400);
      }
      const good = {
        collapsed: ["project:D:/alpha", "project:D:/beta"],
        categories: { projects: true, tasks: true, dispatched: false },
      };
      const saved = await (await fetch(`${first.url.split("?")[0]}api/settings`, {
        method: "POST", headers: h1, body: JSON.stringify({ key: "sidebar_fold", value: good }),
      })).json() as { values: Record<string, unknown> };
      assert.deepEqual(saved.values.sidebar_fold, good);
      assert.equal(PROJECT_SETTING_KEYS.includes("sidebar_fold"), false, "a project file cannot override sidebar_fold");
    } finally {
      first.hub.close();
      first.http.close();
      first.http.closeAllConnections?.();
    }

    // A brand-new service on a fresh (different) port reads the same fold back from NEXON_HOME.
    const second = await startServer({ store: new SessionStore(home), mcp: false, port: 0 });
    assert.notEqual(new URL(second.url).port, new URL(first.url).port, "the restart picked a new port");
    const token2 = new URL(second.url).searchParams.get("token")!;
    try {
      const read = await (await fetch(`${second.url.split("?")[0]}api/settings`, {
        headers: { Authorization: `Bearer ${token2}` },
      })).json() as { values: { sidebar_fold: unknown } };
      assert.deepEqual(read.values.sidebar_fold, {
        collapsed: ["project:D:/alpha", "project:D:/beta"],
        categories: { projects: true, tasks: true, dispatched: false },
      });
    } finally {
      second.hub.close();
      second.http.close();
      second.http.closeAllConnections?.();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("recent_project persists across restarts and reaches the boot script", async () => {
  const home = tmp("nexon-recent-home-");
  const first = await startServer({ store: new SessionStore(home), mcp: false });
  const base = first.url.split("?")[0];
  const headers = { Authorization: `Bearer ${new URL(first.url).searchParams.get("token")}`, "Content-Type": "application/json" };
  const boot = async () => (await fetch(`${base}api/boot.js`, { headers })).text();
  try {
    assert.match(await boot(), /var recent = undefined;/, "an older settings file leaves the legacy fallback possible");
    for (const bad of [5, "   ", "x".repeat(4097), ["a"]]) {
      const res = await fetch(`${base}api/settings`, {
        method: "POST", headers, body: JSON.stringify({ key: "recent_project", value: bad }),
      });
      assert.equal(res.status, 400, `refuses ${JSON.stringify(bad).slice(0, 40)}`);
    }
    const good = "D:/projects/alpha";
    const saved = await (await fetch(`${base}api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "recent_project", value: good }),
    })).json() as { values: Record<string, unknown> };
    assert.equal(saved.values.recent_project, good);
    assert.equal(PROJECT_SETTING_KEYS.includes("recent_project"), false, "a project file cannot override recent_project");
    assert.match(await boot(), /var recent = "D:\/projects\/alpha";/, "the first frame knows the saved scope");
  } finally {
    first.hub.close();
    first.http.close();
    first.http.closeAllConnections?.();
  }

  const second = await startServer({ store: new SessionStore(home), mcp: false, port: 0 });
  const base2 = second.url.split("?")[0];
  const headers2 = { Authorization: `Bearer ${new URL(second.url).searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const read = await (await fetch(`${base2}api/settings`, { headers: headers2 })).json() as { values: { recent_project: unknown } };
    assert.equal(read.values.recent_project, "D:/projects/alpha", "a new port reads the same project back");
    const cleared = await (await fetch(`${base2}api/settings`, {
      method: "POST", headers: headers2, body: JSON.stringify({ key: "recent_project", value: null }),
    })).json() as { values: { recent_project: unknown } };
    assert.equal(cleared.values.recent_project, null, "choosing the temporary workspace is remembered as null");
    assert.match(await (await fetch(`${base2}api/boot.js`, { headers: headers2 })).text(), /var recent = null;/);
  } finally {
    second.hub.close();
    second.http.close();
    second.http.closeAllConnections?.();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("parseFoldStateText reads legacy sidebar localStorage shapes safely", () => {
  assert.equal(parseFoldStateText(null, false), null);
  assert.equal(parseFoldStateText("{broken", false), null);
  assert.deepEqual(
    parseFoldStateText(JSON.stringify({
      collapsedProjects: { "project:D:/a": true, "project:D:/b": false },
      categories: { projects: false, tasks: true, dispatched: false },
    }), false),
    {
      collapsedProjects: { "project:D:/a": true },
      categories: { projects: false, tasks: true, dispatched: false },
    },
  );
});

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
