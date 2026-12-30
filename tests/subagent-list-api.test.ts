import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startServer, type RunningServer } from "../src/server.js";
import { SessionStore, settingsPath } from "../src/session.js";

interface Answer {
  status: number;
  text: string;
  body: any;
}

interface Harness {
  home: string;
  call(method: string, target: string, body?: unknown): Promise<Answer>;
  close(): Promise<void>;
}

async function openHarness(): Promise<Harness> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-subagent-list-api-"));
  const running: RunningServer = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  return {
    home,
    async call(method, target, body) {
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(`${url.origin}${target}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, text, body: text ? JSON.parse(text) : null };
    },
    async close() {
      running.hub.close();
      running.http.closeAllConnections?.();
      await new Promise<void>((resolve) => running.http.close(() => resolve()));
    },
  };
}

/** What `settings.json` holds, as the task path reads it. */
function onDisk(home: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(settingsPath(home), "utf8")) as Record<string, unknown>;
}

/** The folder file a saved sub-agent lives in, or null when it is not there. */
function agentFileText(home: string, name: string): string | null {
  const file = path.join(home, "agents", `${name}.md`);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

function profile(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, description: `${name} sub-agent`, ...extra };
}

test("the service reads the two built-ins and an empty installed list", async () => {
  const h = await openHarness();
  try {
    const answer = await h.call("GET", "/api/settings");
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.values.subagents, []);
    assert.deepEqual(answer.body.values.subagent_overrides, {});
    const builtins = answer.body.values.subagent_builtins as Array<Record<string, unknown>>;
    assert.deepEqual(builtins.map((row) => row.name), ["general-purpose", "explore"]);
    assert.equal(builtins[0].tools, null, "the general sub-agent may use every tool");
    assert.deepEqual(builtins[1].tools, [
      "goal", "task", "render_widget", "present_plan", "update_steps", "bash", "code", "read", "grep", "find",
      "fetch", "websearch", "memory", "skill_search", "session_search", "schedule", "review", "tool_search",
      "code_index_status", "code_index_lookup", "code_index_map",
    ]);
    assert.ok(typeof builtins[0].description === "string" && builtins[0].description.length > 0);
  } finally {
    await h.close();
  }
});

test("the sub-agent list is saved, bounded and cleared, and a bad row writes nothing", async () => {
  const h = await openHarness();
  try {
    const provider = await h.call("POST", "/api/providers", {
      name: "Cheap", protocol: "openai-chat", apiBase: "https://cheap.example.test/v1", models: ["cheap-model"],
    });
    assert.equal(provider.status, 200, provider.text);
    const providerId = provider.body.provider.id as string;

    const entry = profile("cheap-search", {
      model: "cheap-model",
      provider: providerId,
      effort: "low",
      tools: ["read", "grep"],
      instructions: "Read only.",
      unknownField: "dropped",
    });
    const saved = await h.call("POST", "/api/settings", { key: "subagents", value: [entry] });
    assert.equal(saved.status, 200, saved.text);
    assert.deepEqual(saved.body.values.subagents, [{
      name: "cheap-search",
      description: "cheap-search sub-agent",
      model: "cheap-model",
      provider: providerId,
      effort: "low",
      tools: ["read", "grep"],
      instructions: "Read only.",
    }], "the page gets the validated entry, with the unknown field dropped");
    // The entry lives in the agents folder, not in settings.json.
    const savedFile = agentFileText(h.home, "cheap-search");
    assert.ok(savedFile !== null && savedFile.includes("cheap-model"), "saving the list wrote the folder file");
    assert.ok(!fs.existsSync(settingsPath(h.home)) || !("subagents" in onDisk(h.home)), "settings.json holds no sub-agents list");

    // One unusable row refuses the whole list, so what is stored stays exactly what it was.
    const badValues: Array<[string, unknown]> = [
      ["not a list", "nope"],
      ["a short name", [profile("ab")]],
      ["a bad name", [profile("bad name")]],
      ["a duplicate", [profile("twin"), profile("twin")]],
      ["a built-in name", [profile("explore")]],
      ["an empty description", [{ name: "valid-name", description: "  " }]],
      ["a long description", [{ name: "valid-name", description: "x".repeat(4001) }]],
      ["a bad effort", [profile("valid-name", { effort: "turbo" })]],
      ["no tools", [profile("valid-name", { tools: [] })]],
      ["too many tools", [profile("valid-name", { tools: Array.from({ length: 33 }, (_, i) => `t${i}`) })]],
      ["a bad tool name", [profile("valid-name", { tools: ["bad name"] })]],
      ["an unknown provider", [profile("valid-name", { provider: "no-such-profile" })]],
      ["long instructions", [profile("valid-name", { instructions: "x".repeat(8001) })]],
    ];
    for (const [label, value] of badValues) {
      const refused = await h.call("POST", "/api/settings", { key: "subagents", value });
      assert.equal(refused.status, 400, `${label} must be refused`);
      assert.ok(typeof refused.body.error === "string" && refused.body.error.length > 0, `${label} needs a readable reason`);
      assert.equal(agentFileText(h.home, "cheap-search"), savedFile, `${label} must not be written`);
    }

    // A switched-off provider is refused the same way, not stored and failed on later.
    const off = await h.call("POST", "/api/providers", {
      name: "Off", protocol: "openai-chat", apiBase: "https://off.example.test/v1", enabled: false,
    });
    const disabled = await h.call("POST", "/api/settings", {
      key: "subagents", value: [profile("valid-name", { provider: off.body.provider.id })],
    });
    assert.equal(disabled.status, 400);
    assert.equal(agentFileText(h.home, "cheap-search"), savedFile);

    const clearedByArray = await h.call("POST", "/api/settings", { key: "subagents", value: [] });
    assert.equal(clearedByArray.status, 200, clearedByArray.text);
    assert.deepEqual(clearedByArray.body.values.subagents, []);
    assert.equal(agentFileText(h.home, "cheap-search"), null, "an empty list removes the folder file");

    assert.equal((await h.call("POST", "/api/settings", { key: "subagents", value: [entry] })).status, 200);
    const cleared = await h.call("POST", "/api/settings", { key: "subagents", value: null });
    assert.equal(cleared.status, 200, cleared.text);
    assert.deepEqual(cleared.body.values.subagents, []);
    assert.equal(agentFileText(h.home, "cheap-search"), null, "null removes the folder file");
  } finally {
    await h.close();
  }
});

test("overrides are saved for a built-in only, bounded and cleared", async () => {
  const h = await openHarness();
  try {
    const saved = await h.call("POST", "/api/settings", {
      key: "subagent_overrides",
      value: { explore: { model: "small-model", effort: "low" } },
    });
    assert.equal(saved.status, 200, saved.text);
    assert.deepEqual(saved.body.values.subagent_overrides, { explore: { model: "small-model", effort: "low" } });
    assert.deepEqual(onDisk(h.home).subagent_overrides, saved.body.values.subagent_overrides);

    for (const [label, value] of [
      ["an unknown name", { nope: { model: "m" } }],
      ["the general sub-agent", { "general-purpose": { model: "m" } }],
      ["a bad effort", { explore: { effort: "turbo" } }],
      ["an unknown provider", { explore: { provider: "no-such-profile" } }],
      ["a non-object", { explore: "model" }],
      ["not an object", ["explore"]],
    ] as Array<[string, unknown]>) {
      const refused = await h.call("POST", "/api/settings", { key: "subagent_overrides", value });
      assert.equal(refused.status, 400, `${label} must be refused`);
      assert.ok(typeof refused.body.error === "string" && refused.body.error.length > 0);
      assert.deepEqual(onDisk(h.home).subagent_overrides, saved.body.values.subagent_overrides, `${label} must not be written`);
    }

    const clearedByObject = await h.call("POST", "/api/settings", { key: "subagent_overrides", value: {} });
    assert.equal(clearedByObject.status, 200, clearedByObject.text);
    assert.deepEqual(clearedByObject.body.values.subagent_overrides, {});
    assert.ok(!("subagent_overrides" in onDisk(h.home)), "an empty object clears the key");

    assert.equal((await h.call("POST", "/api/settings", {
      key: "subagent_overrides", value: { explore: { model: "m" } },
    })).status, 200);
    const cleared = await h.call("POST", "/api/settings", { key: "subagent_overrides", value: null });
    assert.equal(cleared.status, 200, cleared.text);
    assert.ok(!("subagent_overrides" in onDisk(h.home)), "null clears the key");
  } finally {
    await h.close();
  }
});

test("a hand-edited settings file reads as the validated list", async () => {
  const h = await openHarness();
  try {
    fs.writeFileSync(settingsPath(h.home), JSON.stringify({
      subagents: [
        "junk",
        { name: "ok-name", description: "Kept" },
        { name: "bad name", description: "Dropped" },
        { name: "explore", description: "Dropped, built-in" },
      ],
      subagent_overrides: { explore: { model: "m" }, nope: { model: "dropped" } },
    }));
    const answer = await h.call("GET", "/api/settings");
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.values.subagents, [{ name: "ok-name", description: "Kept" }]);
    assert.deepEqual(answer.body.values.subagent_overrides, { explore: { model: "m" } });
  } finally {
    await h.close();
  }
});

test("GET /api/subagents lists the person's own sub-agents before built-ins without leaking instructions", async () => {
  const h = await openHarness();
  try {
    const save = await h.call("POST", "/api/settings", {
      key: "subagents",
      value: [{ name: "code-reviewer", description: "Reviews diffs", instructions: "secret prompt" }],
    });
    assert.equal(save.status, 200, save.text);

    const listed = await h.call("GET", "/api/subagents");
    assert.equal(listed.status, 200, listed.text);
    const rows = listed.body.subagents as Array<{ name: string; description: string; source: string; instructions?: unknown }>;
    assert.equal(rows[0].name, "code-reviewer");
    assert.equal(rows[0].source, "dir");
    assert.deepEqual(listed.body.problems, []);
    assert.equal(rows[0].description, "Reviews diffs");
    assert.equal("instructions" in rows[0], false);
    assert.ok(rows.some((row) => row.name === "general-purpose" && row.source === "builtin"));
    assert.ok(rows.some((row) => row.name === "explore" && row.source === "builtin"));
  } finally {
    await h.close();
  }
});
