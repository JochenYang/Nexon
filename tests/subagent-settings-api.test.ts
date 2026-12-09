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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-subagent-settings-"));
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

test("the sub-agent's model and provider are read, saved, bounded and cleared", async () => {
  const h = await openHarness();
  try {
    const first = await h.call("GET", "/api/settings");
    assert.equal(first.status, 200);
    assert.equal(first.body.values.worker_model, "", "an unset sub-agent model reads as inherit");
    assert.equal(first.body.values.worker_provider, "", "an unset sub-agent provider reads as inherit");

    const model = await h.call("POST", "/api/settings", { key: "worker_model", value: " cheap-model " });
    assert.equal(model.status, 200, model.text);
    assert.equal(model.body.values.worker_model, "cheap-model");
    assert.equal(onDisk(h.home).worker_model, "cheap-model");

    // A value the page could not have sent is refused, and what is stored stays.
    for (const bad of [123, true, "   ", "x".repeat(201)]) {
      const refused = await h.call("POST", "/api/settings", { key: "worker_model", value: bad });
      assert.equal(refused.status, 400, `worker_model=${JSON.stringify(bad)} must be refused`);
    }
    assert.equal(onDisk(h.home).worker_model, "cheap-model", "a refused value must not be written");

    const cleared = await h.call("POST", "/api/settings", { key: "worker_model", value: "" });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(cleared.body.values.worker_model, "");
    assert.ok(!("worker_model" in onDisk(h.home)), "clearing removes the key, so the sub-agent inherits");

    // A hand-edited value of another type reads as inherit, the way the task path reads it.
    fs.writeFileSync(settingsPath(h.home), JSON.stringify({ worker_model: 42 }));
    const hand = await h.call("GET", "/api/settings");
    assert.equal(hand.body.values.worker_model, "");

    const created = await h.call("POST", "/api/providers", {
      name: "Worker Provider",
      protocol: "openai-chat",
      apiBase: "https://worker.example.test/v1",
      models: ["cheap-model"],
    });
    assert.equal(created.status, 200, created.text);
    const id = created.body.provider.id as string;

    const unknown = await h.call("POST", "/api/settings", { key: "worker_provider", value: "no-such-provider" });
    assert.equal(unknown.status, 400, "a provider that is not stored would make every sub-agent fail");
    assert.ok(!("worker_provider" in onDisk(h.home)), "a refused provider is not saved");

    const off = await h.call("POST", "/api/providers", {
      name: "Switched Off",
      protocol: "openai-chat",
      apiBase: "https://off.example.test/v1",
      enabled: false,
    });
    assert.equal(off.status, 200, off.text);
    const disabled = await h.call("POST", "/api/settings", { key: "worker_provider", value: off.body.provider.id });
    assert.equal(disabled.status, 400, "a switched-off provider would make every sub-agent fail");
    assert.ok(!("worker_provider" in onDisk(h.home)));

    const saved = await h.call("POST", "/api/settings", { key: "worker_provider", value: id });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.values.worker_provider, id);
    assert.equal(onDisk(h.home).worker_provider, id);

    const dropped = await h.call("POST", "/api/settings", { key: "worker_provider", value: null });
    assert.equal(dropped.status, 200, dropped.text);
    assert.equal(dropped.body.values.worker_provider, "");
    assert.ok(!("worker_provider" in onDisk(h.home)), "clearing removes the key, so the sub-agent inherits");
  } finally {
    await h.close();
  }
});

test("the sub-agent's model and provider are stored as one line", async () => {
  const h = await openHarness();
  try {
    const saved = await h.call("POST", "/api/settings", { key: "worker_model", value: "  cheap\nmodel\t " });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.values.worker_model, "cheap model", "line breaks and controls collapse into one line");
    assert.equal(onDisk(h.home).worker_model, "cheap model");

    const long = await h.call("POST", "/api/settings", { key: "worker_model", value: "x".repeat(201) });
    assert.equal(long.status, 400, "the bound is checked after the one-line form");
    assert.equal(onDisk(h.home).worker_model, "cheap model");

    const created = await h.call("POST", "/api/providers", {
      name: "Names", protocol: "openai-chat", apiBase: "https://names.example.test/v1", models: ["m"],
    });
    assert.equal(created.status, 200, created.text);
    const id = created.body.provider.id as string;

    const provider = await h.call("POST", "/api/settings", { key: "worker_provider", value: `\n ${id} \t` });
    assert.equal(provider.status, 200, provider.text);
    assert.equal(provider.body.values.worker_provider, id, "the provider id is looked up after normalizing");
    assert.equal(onDisk(h.home).worker_provider, id);
  } finally {
    await h.close();
  }
});

test("the sub-agent's effort is read, bounded to the known levels and cleared", async () => {
  const h = await openHarness();
  try {
    const first = await h.call("GET", "/api/settings");
    assert.equal(first.status, 200);
    assert.equal(first.body.values.worker_effort, "", "an unset sub-agent effort reads as the new-session default");

    const saved = await h.call("POST", "/api/settings", { key: "worker_effort", value: "high" });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.values.worker_effort, "high");
    assert.equal(onDisk(h.home).worker_effort, "high");

    // Only a level the kernel knows may be stored; a refused value leaves the stored one alone.
    for (const bad of ["turbo", "high ", 7, true]) {
      const refused = await h.call("POST", "/api/settings", { key: "worker_effort", value: bad });
      assert.equal(refused.status, 400, `worker_effort=${JSON.stringify(bad)} must be refused`);
      assert.equal(onDisk(h.home).worker_effort, "high", "a refused value must not be written");
    }

    const cleared = await h.call("POST", "/api/settings", { key: "worker_effort", value: null });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(cleared.body.values.worker_effort, "");
    assert.ok(!("worker_effort" in onDisk(h.home)), "clearing removes the key");

    fs.writeFileSync(settingsPath(h.home), JSON.stringify({ worker_effort: 42 }));
    const hand = await h.call("GET", "/api/settings");
    assert.equal(hand.body.values.worker_effort, "", "a hand-edited value of another type reads as unset");
  } finally {
    await h.close();
  }
});
