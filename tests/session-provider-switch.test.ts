import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { WebHub, startServer } from "../src/server.js";
import { SessionStore, loadSettings, saveSettings } from "../src/session.js";
import { saveProvider, deleteProvider } from "../src/providers/store.js";

/**
 * A model picked in the composer belongs to the open conversation: the service switches its
 * provider and its model together, and the pick survives the conversation being reopened.
 * A conversation that never picked still follows the saved default.
 */

function tmpHome(prefix = "nexon-session-provider-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A local endpoint that answers one streaming reply and remembers what it was asked. */
async function endpoint(): Promise<{ apiBase: string; requests: string[]; close: () => Promise<void> }> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      requests.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    apiBase: `http://127.0.0.1:${port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("a conversation switched to another provider's model sends there, and keeps the pick when reopened", async () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-provider-cwd-"));
  const first = await endpoint();
  const second = await endpoint();
  try {
    const alpha = saveProvider(home, {
      name: "Alpha",
      protocol: "openai-chat",
      apiBase: first.apiBase,
      models: [{ id: "alpha-model", contextWindow: 1000 }],
    });
    const beta = saveProvider(home, {
      name: "Beta",
      protocol: "openai-chat",
      apiBase: second.apiBase,
      models: [{ id: "beta-model", contextWindow: 2000 }],
    });
    saveSettings({ provider: alpha.id, model: "alpha-model", auto_compact: false }, home);

    const hub = new WebHub({ store: new SessionStore(home) });
    const id = hub.store.create(cwd).id;
    const session = hub.controller(id);
    assert.ok(session, "the hub opened the session");
    try {
      assert.equal(session.state().provider_id, alpha.id);
      session.configure("model", { providerId: beta.id, model: "beta-model" });
      const state = session.state();
      assert.equal(state.provider_id, beta.id, "the conversation names the provider it was switched to");
      assert.equal(state.model, "beta-model");
      assert.equal(state.context_window, 2000, "the window follows the new model");

      await session.agent.send("hi");
      assert.equal(first.requests.length, 0, "nothing went to the provider the conversation left");
      assert.equal(second.requests.length, 1, "the request went to the provider it was switched to");
      assert.equal(JSON.parse(second.requests[0]).model, "beta-model");
    } finally {
      session.close();
    }

    // The saved default moves on; the conversation that made its own pick does not.
    saveSettings({ provider: alpha.id, model: "alpha-model" }, home);
    const reopened = new WebHub({ store: new SessionStore(home) }).controller(id);
    assert.ok(reopened, "the conversation reopened");
    try {
      assert.equal(reopened.state().provider_id, beta.id, "the pick survives the service restarting");
      assert.equal(reopened.state().model, "beta-model");
      assert.equal(reopened.state().context_window, 2000);
    } finally {
      reopened.close();
    }
  } finally {
    await first.close();
    await second.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a conversation that never picked a model still follows the saved default", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-provider-cwd-"));
  try {
    const alpha = saveProvider(home, {
      name: "Alpha",
      protocol: "openai-chat",
      apiBase: "https://alpha.example.test/v1",
      models: [{ id: "alpha-model" }],
    });
    const beta = saveProvider(home, {
      name: "Beta",
      protocol: "openai-chat",
      apiBase: "https://beta.example.test/v1",
      models: [{ id: "beta-model" }],
    });
    saveSettings({ provider: alpha.id, model: "alpha-model" }, home);
    const id = new SessionStore(home).create(cwd).id;
    const first = new WebHub({ store: new SessionStore(home) }).controller(id);
    assert.ok(first);
    first.close();

    saveSettings({ provider: beta.id, model: "beta-model" }, home);
    const reopened = new WebHub({ store: new SessionStore(home) }).controller(id);
    assert.ok(reopened);
    try {
      assert.equal(reopened.state().provider_id, beta.id);
      assert.equal(reopened.state().model, "beta-model");
    } finally {
      reopened.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a pick naming a provider that does not exist is refused, and the conversation is left as it was", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-provider-cwd-"));
  try {
    const alpha = saveProvider(home, {
      name: "Alpha",
      protocol: "openai-chat",
      apiBase: "https://alpha.example.test/v1",
      models: [{ id: "alpha-model", contextWindow: 1000 }],
    });
    saveSettings({ provider: alpha.id, model: "alpha-model" }, home);
    const session = new WebHub({ store: new SessionStore(home) }).controller(new SessionStore(home).create(cwd).id);
    assert.ok(session);
    try {
      assert.throws(() => session.configure("model", { providerId: "no-such-provider", model: "x" }), /Unknown provider/);
      const state = session.state();
      assert.equal(state.provider_id, alpha.id, "a refused pick switches nothing");
      assert.equal(state.model, "alpha-model");
      assert.equal(state.context_window, 1000);
      // A malformed pick is no pick at all.
      session.configure("model", { model: 42 });
      session.configure("model", null);
      assert.equal(session.state().model, "alpha-model");
    } finally {
      session.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a model entry without a window takes the one the catalog copy on disk lists", () => {
  const home = tmpHome("nexon-session-catalog-");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-catalog-cwd-"));
  try {
    fs.mkdirSync(path.join(home, "cache"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "cache", "models-dev.json"),
      JSON.stringify({
        fetchedAt: Date.now(),
        models: {
          "catalog-model": [{ provider: "alpha", contextWindow: 1_000_000 }],
          "own-window": [{ provider: "alpha", contextWindow: 4096 }],
          "unlisted-model": [{ provider: "alpha", contextWindow: 8192 }],
        },
      }),
    );
    const alpha = saveProvider(home, {
      name: "Alpha",
      protocol: "openai-chat",
      apiBase: "https://alpha.example.test/v1",
      models: [{ id: "catalog-model" }, { id: "own-window", contextWindow: 128_000 }, { id: "no-entry" }],
    });
    saveSettings({ provider: alpha.id, model: "catalog-model" }, home);

    const hub = new WebHub({ store: new SessionStore(home) });
    const session = hub.controller(hub.store.create(cwd).id);
    assert.ok(session);
    try {
      assert.equal(session.state().context_window, 1_000_000, "the catalog answers for a model the profile leaves blank");
      session.configure("model", "own-window");
      assert.equal(session.state().context_window, 128_000, "the profile's own window still wins");
      session.configure("model", "no-entry");
      assert.equal(session.state().context_window, 0, "a model nothing lists has no window");
    } finally {
      session.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the window this home configures outranks the catalog, and the profile's own outranks both", () => {
  const home = tmpHome("nexon-session-configured-window-");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-configured-cwd-"));
  try {
    fs.mkdirSync(path.join(home, "cache"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "cache", "models-dev.json"),
      JSON.stringify({
        fetchedAt: Date.now(),
        models: {
          "catalog-model": [{ provider: "alpha", contextWindow: 1_000_000 }],
          "own-window": [{ provider: "alpha", contextWindow: 4096 }],
        },
      }),
    );
    // What the person wrote for themselves: a window they measured, not one a public list guessed.
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ contextWindow: 50_000 }));
    const alpha = saveProvider(home, {
      name: "Alpha",
      protocol: "openai-chat",
      apiBase: "https://alpha.example.test/v1",
      models: [{ id: "catalog-model" }, { id: "own-window", contextWindow: 128_000 }, { id: "unlisted-model" }],
    });
    saveSettings({ provider: alpha.id, model: "catalog-model" }, home);

    const hub = new WebHub({ store: new SessionStore(home) });
    const session = hub.controller(hub.store.create(cwd).id);
    assert.ok(session);
    try {
      assert.equal(session.state().context_window, 50_000, "the configured window is a deliberate choice");
      session.configure("model", "own-window");
      assert.equal(session.state().context_window, 128_000, "a model's own entry still wins");
      session.configure("model", "unlisted-model");
      assert.equal(session.state().context_window, 50_000, "a model nothing lists falls back to the configured window");
    } finally {
      session.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a conversation whose provider was deleted is refused, and a new pick reopens the same conversation", async () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-provider-cwd-"));
  const first = await endpoint();
  const second = await endpoint();
  try {
    const alpha = saveProvider(home, {
      name: "Alpha",
      protocol: "openai-chat",
      apiBase: first.apiBase,
      models: [{ id: "alpha-model" }],
    });
    const beta = saveProvider(home, {
      name: "Beta",
      protocol: "openai-chat",
      apiBase: second.apiBase,
      models: [{ id: "beta-model" }],
    });
    saveSettings({ provider: alpha.id, model: "alpha-model" }, home);

    const hub = new WebHub({ store: new SessionStore(home) });
    const id = hub.store.create(cwd).id;
    const session = hub.controller(id);
    assert.ok(session);
    session.configure("model", { providerId: beta.id, model: "beta-model" });
    session.close();

    // The provider this conversation was switched to is removed; another one is still there and is
    // even the saved default. Silently continuing would send the conversation's prompt to it.
    assert.equal(deleteProvider(home, beta.id), true);
    saveSettings({ provider: alpha.id, model: "alpha-model" }, home);
    const reopened = new WebHub({ store: new SessionStore(home) });
    assert.throws(() => reopened.controller(id), /no longer exists/);
    assert.equal(first.requests.length, 0, "nothing went to the provider that is left");
    assert.equal(second.requests.length, 0);

    // The service says so with a status the page can act on, on every route that needs the
    // conversation — and picking a model again reopens this very conversation.
    const running = await startServer({ store: new SessionStore(home), mcp: false });
    const url = new URL(running.url);
    const origin = url.origin;
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
    try {
      const opened = await fetch(`${origin}/api/sessions/${id}`, { headers });
      assert.equal(opened.status, 409);
      const refused = await opened.json() as { error: string; code?: string };
      assert.equal(refused.code, "provider-gone");
      assert.match(refused.error, /no longer exists/);

      // A pick that names no provider cannot repair it: the record still points at the deleted one.
      const blind = await fetch(`${origin}/api/sessions/${id}/config`, {
        method: "POST", headers, body: JSON.stringify({ key: "model", value: "alpha-model" }),
      });
      assert.equal(blind.status, 409);

      const repaired = await fetch(`${origin}/api/sessions/${id}/config`, {
        method: "POST", headers, body: JSON.stringify({ key: "model", value: { providerId: alpha.id, model: "alpha-model" } }),
      });
      assert.equal(repaired.status, 200);
      const state = (await repaired.json()) as { state: { provider_id: string; model: string } };
      assert.equal(state.state.provider_id, alpha.id);
      assert.equal(state.state.model, "alpha-model");

      const again = await fetch(`${origin}/api/sessions/${id}`, { headers });
      assert.equal(again.status, 200, "the conversation opens again");
      assert.equal(((await again.json()) as { state: { provider_id: string } }).state.provider_id, alpha.id);
    } finally {
      await new Promise<void>((resolve) => running.http.close(() => resolve()));
    }
  } finally {
    await first.close();
    await second.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a malformed model pick is refused by the service, and the conversation keeps its model", async () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-provider-cwd-"));
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const origin = url.origin;
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const alpha = saveProvider(home, {
      name: "Alpha",
      protocol: "openai-chat",
      apiBase: "https://alpha.example.test/v1",
      models: [{ id: "alpha-model", contextWindow: 1000 }],
    });
    saveSettings({ provider: alpha.id, model: "alpha-model" }, home);
    const made = await (await fetch(`${origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd }),
    })).json() as { id: string };
    assert.ok(made.id);
    const pick = async (value: unknown) => {
      const res = await fetch(`${origin}/api/sessions/${made.id}/config`, {
        method: "POST", headers, body: JSON.stringify({ key: "model", value }),
      });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    const state = async () => {
      const res = await fetch(`${origin}/api/sessions/${made.id}`, { headers });
      return (await res.json() as { state: Record<string, unknown> }).state;
    };

    // A provider that is not a string, or a model id that is missing or unbounded: none of these
    // may be read as "keep the provider, change the model".
    for (const bad of [
      { model: 42 },
      { model: "" },
      { model: "   " },
      { model: "x".repeat(201) },
      { providerId: 7, model: "alpha-model" },
      { providerId: null, model: "alpha-model" },
      { providerId: ["alpha"], model: "alpha-model" },
      {},
      // The plain form names a model of the conversation's own provider, and is bounded the same way.
      "x".repeat(201),
      "   ",
    ]) {
      const refused = await pick(bad);
      assert.equal(refused.status, 400, `${JSON.stringify(bad).slice(0, 60)} is refused`);
    }
    // A provider that does not exist is the request's fault as well, and says why.
    const unknown = await pick({ providerId: "no-such-provider", model: "alpha-model" });
    assert.equal(unknown.status, 400);
    assert.match(String(unknown.body.error), /Unknown provider/);

    const after = await state();
    assert.equal(after.model, "alpha-model", "a refused pick switches nothing");
    assert.equal(after.provider_id, alpha.id);
    assert.equal(after.context_window, 1000);

    const accepted = await pick({ providerId: alpha.id, model: "alpha-model" });
    assert.equal(accepted.status, 200);

    // The saved defaults a new conversation starts from are bounded the same way.
    for (const bad of [
      { key: "model", value: "x".repeat(201) },
      { key: "model", value: 42 },
      { key: "model", value: "  " },
      { key: "provider", value: 7 },
    ]) {
      const res = await fetch(`${origin}/api/settings`, { method: "POST", headers, body: JSON.stringify(bad) });
      assert.equal(res.status, 400, `${JSON.stringify(bad).slice(0, 60)} is refused`);
    }
    assert.equal(loadSettings(home).model, "alpha-model", "a refused default changes nothing");
    assert.equal(loadSettings(home).provider, alpha.id);
  } finally {
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
