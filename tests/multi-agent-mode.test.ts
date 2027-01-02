import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { PROJECT_SETTING_KEYS, SETTINGS_SCHEMA, validateSettingValue } from "../src/settings-schema.js";
import {
  loadSettings, resolveDispatchMode, saveSettings, settingsPath, SessionStore,
} from "../src/session.js";
import { startServer } from "../src/server.js";
import {
  SUBAGENT_ACCESS_CEILINGS, SUBAGENT_EXECUTE_CEILING, SUBAGENT_ROLE_CEILINGS,
  accessToolsFor, effectiveSubagentTools, resolveSubagent, subagentDirProblems, subagentToolsFor,
  syncUserSubagents, userSubagents, validateSubagents,
} from "../src/subagents.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withHome(fn: (home: string) => void): void {
  const home = tmp("nexon-multi-agent-mode-");
  try {
    fn(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

/* -------------------------------------------------------------------------- */
/* dispatch mode and scheduler switch                                         */
/* -------------------------------------------------------------------------- */

test("resolveDispatchMode: missing key is auto and unconfigured", () => {
  withHome((home) => {
    assert.deepEqual(resolveDispatchMode(home), { mode: "auto", configured: false, diagnostic: null });
  });
});

test("resolveDispatchMode: explicit legal values are kept and marked configured", () => {
  withHome((home) => {
    for (const mode of ["auto", "on_request", "off"] as const) {
      saveSettings({ subagent_dispatch_mode: mode }, home);
      assert.deepEqual(resolveDispatchMode(home), { mode, configured: true, diagnostic: null });
    }
  });
});

test("resolveDispatchMode: illegal enum values fail closed to off with a diagnostic", () => {
  withHome((home) => {
    for (const bad of ["turbo", "", 42, true, ["auto"]]) {
      fs.writeFileSync(settingsPath(home), JSON.stringify({ subagent_dispatch_mode: bad }));
      const resolved = resolveDispatchMode(home);
      assert.equal(resolved.mode, "off", `${JSON.stringify(bad)} must not dispatch on its own`);
      assert.equal(resolved.configured, false);
      assert.ok(resolved.diagnostic !== null, "an illegal value explains itself");
      assert.match(resolved.diagnostic, /subagent_dispatch_mode/);
    }
  });
});

test("resolveDispatchMode: a damaged settings file fails closed to off and is not read as auto", () => {
  withHome((home) => {
    fs.writeFileSync(settingsPath(home), "{not json");
    const resolved = resolveDispatchMode(home);
    assert.equal(resolved.mode, "off", "a broken file must not grant autonomous dispatch");
    assert.equal(resolved.configured, false);
    assert.ok(resolved.diagnostic !== null);
    assert.match(resolved.diagnostic, /settings\.json/);
  });
});

test("resolveDispatchMode: missing is auto, explicit off is the single switch", () => {
  withHome((home) => {
    assert.deepEqual(resolveDispatchMode(home), { mode: "auto", configured: false, diagnostic: null });
    saveSettings({ subagent_dispatch_mode: "off" }, home);
    assert.equal(resolveDispatchMode(home).mode, "off");
    saveSettings({ subagent_dispatch_mode: "auto" }, home);
    assert.equal(resolveDispatchMode(home).mode, "auto");
    saveSettings({ subagent_dispatch_mode: null }, home);
    assert.equal(resolveDispatchMode(home).mode, "auto");
  });
});

test("the one dispatch mode key is a schema setting, global-only, and validated as enum", () => {
  assert.deepEqual(SETTINGS_SCHEMA.subagent_dispatch_mode.values, ["auto", "on_request", "off"]);
  assert.equal(SETTINGS_SCHEMA.subagent_dispatch_mode.default, "auto");
  assert.notEqual(SETTINGS_SCHEMA.subagent_dispatch_mode.project, true);
  assert.equal("subagent_scheduler" in SETTINGS_SCHEMA, false, "there is no second internal switch key");
  assert.equal(PROJECT_SETTING_KEYS.includes("subagent_dispatch_mode"), false, "global-only");
  assert.equal(validateSettingValue("subagent_dispatch_mode", "on_request"), null);
  assert.match(String(validateSettingValue("subagent_dispatch_mode", "turbo")), /subagent_dispatch_mode/);
});

test("the settings route writes the dispatch mode and refuses unknown keys", async () => {
  const home = tmp("nexon-multi-agent-route-");
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  const post = (body: unknown) => fetch(`${url.origin}/api/settings`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    const saved = await post({ key: "subagent_dispatch_mode", value: "on_request" });
    assert.equal(saved.status, 200);
    assert.equal(loadSettings(home).subagent_dispatch_mode, "on_request");

    const refused = await post({ key: "subagent_dispatch_mode", value: "turbo" });
    assert.equal(refused.status, 400);
    assert.equal(loadSettings(home).subagent_dispatch_mode, "on_request", "a refused value is not written");

    const cleared = await post({ key: "subagent_dispatch_mode", value: null });
    assert.equal(cleared.status, 200);
    assert.equal(loadSettings(home).subagent_dispatch_mode, undefined, "null clears back to the default");

    const unknown = await post({ key: "subagent_scheduler", value: "on" });
    assert.equal(unknown.status, 400, "the old internal switch key is not a setting anymore");
  } finally {
    running.hub.close();
    running.http.close();
    running.http.closeAllConnections?.();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* -------------------------------------------------------------------------- */
/* role access tiers                                                          */
/* -------------------------------------------------------------------------- */

test("accessToolsFor: inspect is read-only and excludes shell, script, writes and side effects", () => {
  const inspect = accessToolsFor("inspect");
  assert.deepEqual([...inspect].sort(), [
    "code_index_lookup", "code_index_map", "code_index_status", "find", "grep", "read", "tool_search",
  ]);
  for (const forbidden of [
    "bash", "code", "write", "edit", "computer", "browser", "agent", "send_message", "task",
    "schedule", "plugin", "ask", "fetch", "websearch",
  ]) {
    assert.equal(inspect.includes(forbidden), false, `inspect must not include ${forbidden}`);
  }
  assert.deepEqual(accessToolsFor("verify"), inspect, "verify has no isolation yet and shares inspect");
  assert.deepEqual(accessToolsFor("edit"), [...SUBAGENT_EXECUTE_CEILING], "edit is the execute ceiling");
  assert.equal(accessToolsFor("edit").includes("agent"), false, "edit cannot dispatch");
  assert.equal(accessToolsFor("edit").includes("send_message"), false);
  assert.deepEqual([...SUBAGENT_ACCESS_CEILINGS.verify], [...SUBAGENT_ACCESS_CEILINGS.inspect]);
  // A fresh array each call: a caller cannot mutate the shared ceiling.
  const first = accessToolsFor("inspect");
  first.push("bash");
  assert.equal(accessToolsFor("inspect").includes("bash"), false);
});

test("an explicit access tier intersects with the profile's own tools and never widens access", () => {
  const inspectOnly = effectiveSubagentTools({
    name: "custom", description: "", tools: ["read", "bash", "write", "grep"], instructions: "", access: "inspect",
  });
  assert.deepEqual(inspectOnly, ["read", "grep"], "tools outside the tier are dropped");

  const editLimited = effectiveSubagentTools({
    name: "custom", description: "", tools: ["read", "agent", "write"], instructions: "", access: "edit",
  });
  assert.deepEqual(editLimited, ["read", "write"], "delegation tools stay out of edit");

  const noList = effectiveSubagentTools({
    name: "custom", description: "", tools: null, instructions: "", access: "inspect",
  });
  assert.deepEqual(noList, accessToolsFor("inspect"), "a null tool list under an access tier means the tier ceiling");
});

test("an empty intersection stays [] and never falls back to null or the role ceiling", () => {
  const profile = {
    name: "custom", description: "", tools: ["bash", "write"], instructions: "", access: "inspect" as const,
  };
  assert.deepEqual(effectiveSubagentTools(profile), []);
  assert.deepEqual(subagentToolsFor(profile), [], "an empty tool set is not widened to every tool");
});

test("old-format profiles without access keep the role-name inference and ceilings", () => {
  assert.equal(effectiveSubagentTools({ name: "general-purpose", description: "", tools: null, instructions: "" }), null);
  assert.deepEqual(
    subagentToolsFor({ name: "general-purpose", description: "", tools: null, instructions: "" }),
    [...SUBAGENT_ROLE_CEILINGS.execute],
  );
  assert.deepEqual(
    subagentToolsFor({ name: "explore", description: "", tools: null, instructions: "" }),
    [...SUBAGENT_ROLE_CEILINGS.explore],
  );
  assert.deepEqual(
    effectiveSubagentTools({
      name: "my-explorer", description: "", tools: ["read", "bash", "write"], instructions: "",
    }),
    ["read", "bash"],
    "the explore role ceiling still applies without an access tier",
  );
  assert.deepEqual(
    effectiveSubagentTools({
      name: "my-verify", description: "", tools: ["read", "agent"], instructions: "",
    }),
    ["read"],
    "the verify role ceiling still applies without an access tier",
  );
  assert.deepEqual(
    effectiveSubagentTools({
      name: "worker", description: "", tools: ["read", "agent"], instructions: "",
    }),
    ["read"],
    "execute keeps dropping delegation tools",
  );
});

test("directory agent files accept and validate the access field", () => {
  withHome((home) => {
    writeFile(path.join(home, "agents", "inspector.md"), [
      "---", "name: inspector", "description: Inspects.", "access: inspect", "---", "Read only.", "",
    ].join("\n"));
    writeFile(path.join(home, "agents", "broken.md"), [
      "---", "name: broken-tier", "description: Bad tier.", "access: admin", "---", "Body.", "",
    ].join("\n"));

    const profile = resolveSubagent(home, "inspector");
    assert.equal(profile?.access, "inspect");
    assert.deepEqual(effectiveSubagentTools(profile!), accessToolsFor("inspect"));
    assert.equal(profile?.tools, null, "no tool list was given, so the tier is the whole surface");

    const problems = subagentDirProblems(home).find((row) => row.file === "broken.md");
    assert.ok(problems !== undefined, "an invalid access tier makes the file unusable");
    assert.match(problems.problem, /access/);
    assert.equal(resolveSubagent(home, "broken-tier"), null);
    assert.deepEqual(userSubagents(home).map((row) => ({ name: row.name, access: row.access })), [
      { name: "inspector", access: "inspect" },
    ]);
  });
});

test("validateSubagents accepts access, rejects illegal values, and the settings list round-trips", () => {
  withHome((home) => {
    assert.throws(
      () => validateSubagents([{ name: "tiered", description: "x", access: "read" }], home),
      /access/,
    );
    assert.throws(
      () => validateSubagents([{ name: "tiered", description: "x", access: 1 }], home),
      /access/,
    );
    const saved = validateSubagents([
      { name: "tiered", description: "Tiered.", access: "verify", tools: ["read", "grep"] },
      { name: "legacy", description: "Old format." },
    ], home);
    assert.equal(saved?.[0]?.access, "verify");
    assert.equal("access" in (saved?.[1] ?? {}), false, "an old entry stays without an access field");

    syncUserSubagents(home, saved!);
    const roundTripped = resolveSubagent(home, "tiered");
    assert.equal(roundTripped?.access, "verify");
    assert.deepEqual(roundTripped?.tools, ["read", "grep"]);
    assert.deepEqual(effectiveSubagentTools(roundTripped!), ["read", "grep"]);
    assert.deepEqual(userSubagents(home).find((row) => row.name === "tiered")?.access, "verify");

    // An unchanged entry keeps its file bytes; a changed tier rewrites it.
    const file = path.join(home, "agents", "tiered.md");
    const before = fs.readFileSync(file, "utf8");
    syncUserSubagents(home, saved!);
    assert.equal(fs.readFileSync(file, "utf8"), before, "an unchanged access tier does not rewrite the file");
    syncUserSubagents(home, [{ name: "tiered", description: "Tiered.", access: "inspect", tools: ["read", "grep"] }]);
    assert.equal(resolveSubagent(home, "tiered")?.access, "inspect");
  });
});
