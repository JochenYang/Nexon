import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startServer, VERSION, type RunningServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import {
  credentialsPath,
  describeKey,
  getProvider,
  providersPath,
  readKey,
  saveProvider,
  setKey,
} from "../src/providers/store.js";
import { isBlockedAddress, isForbiddenTarget, probeProvider } from "../src/providers/probe.js";
import { discoverProviderModels, oauthModelsUrl } from "../src/providers/discovery.js";

/** Long enough that `masked` is first4…last4, and unique to this file. */
const SECRET = "sk-live-abcdefghijklmnopqrstuvwxyz-0123456789";
const ENV_KEY_NAME = "NEXON_PROVIDER_API_TEST_KEY";

interface Answer {
  status: number;
  text: string;
  body: any;
}

interface Harness {
  home: string;
  origin: string;
  call(method: string, target: string, body?: unknown): Promise<Answer>;
  close(): Promise<void>;
}

async function openHarness(): Promise<Harness> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-provider-api-"));
  const running: RunningServer = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  return {
    home,
    origin: url.origin,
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

/** A response body must never contain the key that was written. */
function assertNoSecret(answer: Answer, label: string): void {
  assert.ok(!answer.text.includes(SECRET), `${label} must not carry the API key`);
}

interface StubHit {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface Stub {
  url: string;
  hits: StubHit[];
  close(): Promise<void>;
}

/** A loopback HTTP stub that records every request it answers. */
async function startStub(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<Stub> {
  const hits: StubHit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      hits.push({ url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString() });
      handler(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    hits,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function createProvider(
  h: Harness,
  over: Record<string, unknown> = {},
): Promise<{ id: string; [key: string]: any }> {
  const answer = await h.call("POST", "/api/providers", {
    name: "Test Provider",
    protocol: "openai-chat",
    apiBase: "https://api.example.test/v1",
    ...over,
  });
  assert.equal(answer.status, 200, answer.text);
  assertNoSecret(answer, "POST /api/providers");
  return answer.body.provider;
}

test("providers API: list, create, update and settings never carry the key", async () => {
  const h = await openHarness();
  try {
    const created = await createProvider(h, { models: ["model-a", "model-b"], defaultModel: "model-a" });
    assert.match(created.id, /^test-provider-[0-9a-f]{6}$/);
    assert.equal(created.keyRef, "");
    assert.deepEqual(created.key, { configured: false, source: "none", writable: true });
    assert.deepEqual(created.models, [{ id: "model-a" }, { id: "model-b" }]);
    assert.equal(created.enabled, true, "absent enabled is reported as enabled");

    const wrote = await h.call("POST", `/api/providers/${created.id}/key`, { key: SECRET });
    assert.equal(wrote.status, 200);
    assertNoSecret(wrote, "POST key");
    assert.deepEqual(Object.keys(wrote.body.key).sort(), ["configured", "masked", "source", "writable"]);
    assert.equal(wrote.body.key.configured, true);
    assert.equal(wrote.body.key.source, "store");
    assert.equal(wrote.body.key.writable, true);
    assert.equal(wrote.body.key.masked, "sk-l…6789");

    const list = await h.call("GET", "/api/providers");
    assert.equal(list.status, 200);
    assertNoSecret(list, "GET /api/providers");
    assert.equal(list.body.default, created.id);
    assert.equal(list.body.providers.length, 1);
    const row = list.body.providers[0];
    assert.equal(row.id, created.id);
    assert.equal(row.keyRef, `store:${created.id}`);
    assert.equal(row.key.configured, true);
    assert.ok(!row.key.masked.includes(SECRET));

    // Updating keeps the id and never gains a key field.
    const renamed = await h.call("POST", "/api/providers", {
      id: created.id,
      name: "Renamed",
      protocol: created.protocol,
      apiBase: created.apiBase,
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.provider.id, created.id);
    assert.equal(renamed.body.provider.name, "Renamed");
    assertNoSecret(renamed, "POST update");

    // A pasted key on the profile route is refused, not ignored.
    const withKey = await h.call("POST", "/api/providers", {
      name: "Smuggled", protocol: "openai-chat", apiBase: "https://smuggle.example.test/v1", key: SECRET,
    });
    assert.equal(withKey.status, 400);
    assert.match(withKey.body.error, /key/i);
    assertNoSecret(withKey, "POST with a key");

    // A second, pinned provider becomes the default.
    const pinned = await createProvider(h, { name: "Pinned", apiBase: "https://pinned.example.test/v1", pinned: true });
    const afterPin = await h.call("GET", "/api/providers");
    assert.equal(afterPin.body.default, pinned.id);
    assertNoSecret(afterPin, "GET after pin");

    // The page's settings show and accept the default provider.
    const saved = await h.call("POST", "/api/settings", { key: "provider", value: pinned.id });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.values.provider, pinned.id);
    assertNoSecret(saved, "POST settings provider");
    const settings = await h.call("GET", "/api/settings");
    assert.equal(settings.body.values.provider, pinned.id);
    assertNoSecret(settings, "GET settings");

    const templates = await h.call("GET", "/api/providers/templates");
    assert.equal(templates.status, 200);
    assert.ok(Array.isArray(templates.body.templates));
    assert.ok(templates.body.templates.length >= 5);
    for (const template of templates.body.templates) {
      assert.equal(typeof template.apiBase, "string");
      assert.ok(!JSON.stringify(template).includes(SECRET));
    }

    const exported = await h.call("GET", "/api/providers/export");
    assert.equal(exported.status, 200);
    assert.equal(exported.body.version, 1);
    assert.equal(exported.body.providers.length, 2);
    assertNoSecret(exported, "GET export");
  } finally {
    await h.close();
  }
});

test("providers API: a keyed profile needs an explicit confirmation to change the endpoint host", async () => {
  const h = await openHarness();
  try {
    const provider = await createProvider(h, { apiBase: "https://safe.example.test/v1" });
    await h.call("POST", `/api/providers/${provider.id}/key`, { key: SECRET });

    const unconfirmed = await h.call("POST", "/api/providers", {
      id: provider.id,
      name: provider.name,
      protocol: "openai-chat",
      apiBase: "https://moved.example.test/v1",
      keyRef: `store:${provider.id}`,
    });
    assert.equal(unconfirmed.status, 409, unconfirmed.text);
    assert.equal(unconfirmed.body.code, "key-redirect");
    assert.equal(unconfirmed.body.host, "moved.example.test");
    assert.match(unconfirmed.body.error, /changing the endpoint from https:\/\/safe\.example\.test to https:\/\/moved\.example\.test sends that key there/);
    assertNoSecret(unconfirmed, "an unconfirmed host change");
    assert.equal(
      getProvider(h.home, provider.id)?.apiBase,
      "https://safe.example.test/v1",
      "the profile was not moved",
    );

    const confirmed = await h.call("POST", "/api/providers", {
      id: provider.id,
      name: provider.name,
      protocol: "openai-chat",
      apiBase: "https://moved.example.test/v1",
      keyRef: `store:${provider.id}`,
      confirmKeyRedirect: true,
    });
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(confirmed.body.provider.apiBase, "https://moved.example.test/v1");
    assert.equal(readKey(h.home, provider.id), SECRET);

    // Same host, another path: no confirmation.
    const pathOnly = await h.call("POST", "/api/providers", {
      id: provider.id,
      name: provider.name,
      protocol: "openai-chat",
      apiBase: "https://moved.example.test/v2",
      keyRef: `store:${provider.id}`,
    });
    assert.equal(pathOnly.status, 200, pathOnly.text);
    assert.equal(pathOnly.body.provider.apiBase, "https://moved.example.test/v2");
  } finally {
    await h.close();
  }
});

test("providers API: delete keeps the credential unless dropKey=1", async () => {
  const h = await openHarness();
  try {
    const first = await createProvider(h);
    await h.call("POST", `/api/providers/${first.id}/key`, { key: SECRET });

    const kept = await h.call("DELETE", `/api/providers/${first.id}`);
    assert.equal(kept.status, 200);
    assert.deepEqual(kept.body, { ok: true, droppedKey: false });
    assertNoSecret(kept, "DELETE provider");
    assert.equal(getProvider(h.home, first.id), null);
    assert.deepEqual(JSON.parse(fs.readFileSync(credentialsPath(h.home), "utf8"))[first.id].key, SECRET);

    const second = await createProvider(h, { name: "Second" });
    await h.call("POST", `/api/providers/${second.id}/key`, { key: SECRET });
    const dropped = await h.call("DELETE", `/api/providers/${second.id}?dropKey=1`);
    assert.equal(dropped.status, 200);
    assert.deepEqual(dropped.body, { ok: true, droppedKey: true });
    assertNoSecret(dropped, "DELETE provider?dropKey=1");
    assert.equal(JSON.parse(fs.readFileSync(credentialsPath(h.home), "utf8"))[second.id], undefined);

    // Nothing to drop: the flag still succeeds and reports false.
    const third = await createProvider(h, { name: "Third" });
    const nothing = await h.call("DELETE", `/api/providers/${third.id}?dropKey=1`);
    assert.deepEqual(nothing.body, { ok: true, droppedKey: false });

    const missing = await h.call("DELETE", "/api/providers/does-not-exist");
    assert.equal(missing.status, 404);
    assertNoSecret(missing, "DELETE unknown provider");
  } finally {
    await h.close();
  }
});

test("providers API: key routes describe the key, support clearing, and refuse env-backed writes", async () => {
  const h = await openHarness();
  try {
    const provider = await createProvider(h);
    const wrote = await h.call("POST", `/api/providers/${provider.id}/key`, { key: SECRET });
    assert.equal(wrote.status, 200);
    assert.equal(wrote.body.key.configured, true);

    const revealed = await h.call("GET", `/api/providers/${provider.id}/key`);
    assert.equal(revealed.status, 200);
    assert.equal(revealed.body.key, SECRET);

    const cleared = await h.call("DELETE", `/api/providers/${provider.id}/key`);
    assert.equal(cleared.status, 200);
    assertNoSecret(cleared, "DELETE key");
    const afterClear = await h.call("GET", `/api/providers/${provider.id}/key`);
    assert.equal(afterClear.status, 404);
    assert.deepEqual(cleared.body.key, { configured: false, source: "none", writable: true });
    assert.equal(readKey(h.home, provider.id), null);
    assert.equal(JSON.parse(fs.readFileSync(credentialsPath(h.home), "utf8"))[provider.id], undefined);

    // Clearing again is idempotent.
    const again = await h.call("DELETE", `/api/providers/${provider.id}/key`);
    assert.deepEqual(again.body.key, { configured: false, source: "none", writable: true });

    const empty = await h.call("POST", `/api/providers/${provider.id}/key`, {});
    assert.equal(empty.status, 400);
    assertNoSecret(empty, "POST key without a key");

    const env = await createProvider(h, { name: "From Env", apiBase: "https://env.example.test/v1", keyRef: `env:${ENV_KEY_NAME}`, confirmKeyRedirect: true });
    const refused = await h.call("POST", `/api/providers/${env.id}/key`, { key: SECRET });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /env:/);
    assertNoSecret(refused, "POST key on an env provider");

    const unknown = await h.call("POST", "/api/providers/nope/key", { key: SECRET });
    assert.equal(unknown.status, 404);
    assertNoSecret(unknown, "POST key on an unknown provider");
    const unknownDelete = await h.call("DELETE", "/api/providers/nope/key");
    assert.equal(unknownDelete.status, 404);
  } finally {
    await h.close();
  }
});

test("providers API: probe refuses loopback, private, link-local and metadata targets", async () => {
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  const h = await openHarness();
  try {
    for (const address of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.0.1", "169.254.169.254", "100.64.0.1"]) {
      assert.equal(isBlockedAddress(address), true, `${address} must be blocked`);
    }
    for (const address of ["::1", "fe80::1", "fc00::1", "ff02::1", "::ffff:127.0.0.1", "2001:db8::1"]) {
      assert.equal(isBlockedAddress(address), true, `${address} must be blocked`);
    }
    for (const address of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700::1111"]) {
      assert.equal(isBlockedAddress(address), false, `${address} must stay allowed`);
    }

    const targets = [
      `${stub.url}/v1`,
      "http://10.1.2.3/v1",
      "http://172.20.0.1/v1",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]:9/v1",
      "http://localhost:9/v1",
    ];
    for (const [index, apiBase] of targets.entries()) {
      const provider = await createProvider(h, { name: `Blocked ${index}`, apiBase });
      await h.call("POST", `/api/providers/${provider.id}/key`, { key: SECRET });
      const probe = await h.call("POST", `/api/providers/${provider.id}/probe`, {
        // A target in the body must be ignored: the profile's apiBase is used.
        url: "https://api.openai.com/v1",
      });
      assert.equal(probe.status, 200, probe.text);
      assertNoSecret(probe, "POST probe");
      assert.equal(probe.body.ok, false, `${apiBase} must be refused`);
      assert.equal(probe.body.status, 0);
      assert.match(probe.body.error, /loopback, private or link-local|Could not resolve/);
    }
    assert.equal(stub.hits.length, 0, "a refused probe must never open a socket");

    const unknown = await h.call("POST", "/api/providers/nope/probe", {});
    assert.equal(unknown.status, 404);
  } finally {
    await h.close();
    await stub.close();
  }
});

test("providers API: probe does not follow a redirect or read the response body", async () => {
  const redirect = await startStub((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(302, { Location: "/elsewhere" });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "should-not-be-reached" }] }));
  });
  const slowBody = await startStub((_req, res) => {
    // Headers now, one partial chunk, and then silence: reading the body would
    // hang until the probe timeout.
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "100000" });
    res.write('{"data":[');
  });
  try {
    const result = await probeProvider(
      { apiBase: `${redirect.url}/v1`, protocol: "openai-chat", apiKey: SECRET },
      { allowPrivate: true, timeoutMs: 2000 },
    );
    assert.equal(result.status, 302);
    assert.equal(result.ok, false);
    assert.ok(!JSON.stringify(result).includes(SECRET));
    assert.equal(redirect.hits.filter((hit) => hit.url.includes("elsewhere")).length, 0, "a redirect must not be followed");
    assert.equal(redirect.hits.length, 1);
    assert.equal(redirect.hits[0].headers.authorization, `Bearer ${SECRET}`, "the probe sends the key in a header");

    const anthropic = await probeProvider(
      { apiBase: `${redirect.url}/v1`, protocol: "anthropic", apiKey: SECRET },
      { allowPrivate: true, timeoutMs: 2000 },
    );
    assert.equal(anthropic.status, 302);
    assert.equal(redirect.hits[1].headers["x-api-key"], SECRET);
    assert.equal(redirect.hits[1].headers["anthropic-version"], "2023-06-01");

    const started = Date.now();
    const unread = await probeProvider(
      { apiBase: slowBody.url, protocol: "openai-chat", apiKey: SECRET },
      { allowPrivate: true, timeoutMs: 1500 },
    );
    assert.equal(unread.status, 200, "the status line is enough");
    assert.equal(unread.ok, true);
    assert.ok(Date.now() - started < 1200, "the probe must not wait for the body");
    assert.ok(!JSON.stringify(unread).includes(SECRET));
  } finally {
    await redirect.close();
    await slowBody.close();
  }
});

test("providers API: model discovery caps the list, keeps capabilities, and never returns the key", async () => {
  const many = Array.from({ length: 250 }, (_, index) => index === 0
    ? {
        id: "m-0",
        reasoning_levels: ["none", "low"],
        context_window: "192000",
        max_output_tokens: "65536",
        modalities: { input: ["text", "image"] },
      }
    : { id: `m-${index}` });
  const stub = await startStub((req, res) => {
    if (req.url?.startsWith("/deny")) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid key" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: many }));
  });
  const h = await openHarness();
  try {
    const provider = await createProvider(h, { name: "Local", apiBase: stub.url });
    await h.call("POST", `/api/providers/${provider.id}/key`, { key: SECRET });

    const found = await h.call("GET", `/api/providers/${provider.id}/models`);
    assert.equal(found.status, 200, found.text);
    assertNoSecret(found, "GET models");
    assert.equal(found.body.models.length, 200);
    assert.deepEqual(found.body.models[0], {
      id: "m-0",
      efforts: ["low"],
      contextWindow: 192000,
      maxOutput: 65536,
      inputs: ["text", "image"],
    });
    assert.ok(Array.isArray(found.body.models[0].efforts), "the route answers the levels as an array");
    assert.deepEqual(found.body.models[199], { id: "m-199" });
    assert.equal(stub.hits.length, 1);
    assert.equal(stub.hits[0].url, "/models");
    assert.equal(stub.hits[0].headers.authorization, `Bearer ${SECRET}`);

    const denied = await createProvider(h, { name: "Denied", apiBase: `${stub.url}/deny` });
    await h.call("POST", `/api/providers/${denied.id}/key`, { key: SECRET });
    const failure = await h.call("GET", `/api/providers/${denied.id}/models`);
    assert.equal(failure.status, 502);
    assert.match(failure.body.error, /HTTP 401/);
    assertNoSecret(failure, "GET models failure");

    const unknown = await h.call("GET", "/api/providers/nope/models");
    assert.equal(unknown.status, 404);
  } finally {
    await h.close();
    await stub.close();
  }
});

test("model discovery maps declared capabilities to Nexon's vocabulary", async () => {
  const payload = {
    data: [
      {
        id: "auto/hy3",
        object: "model",
        display_name: "Hy3",
        reasoning: "true",
        reasoning_levels: ["none", "low", "High", "max", "low", "unknown"],
        context_window: "192000",
        max_output_tokens: "65536",
        modalities: { input: ["text", "image", "image", "unknown"] },
      },
      { id: "auto/hy4flash-free", reasoning_levels: ["high"] },
      { id: "none-only", reasoning_levels: ["none"] },
      { id: "off", reasoning: false, reasoning_levels: ["low", "high"] },
      { id: "off-string", reasoning: "false", supported_reasoning_levels: [{ effort: "high" }] },
      { id: "silent" },
      { id: "reasoning-true", reasoning: true },
      {
        id: "supported",
        supported_reasoning_levels: [{ effort: "NONE" }, { effort: "low" }, { effort: "bogus" }, {}, "high"],
      },
      { id: "supported-none", supported_reasoning_levels: [{ effort: "none" }] },
      { id: "context-length", context_length: 128000, max_output_tokens: 0 },
      { id: "prefers-context-window", context_window: 5, context_length: 999 },
      { id: "bad-numbers", context_window: "1.5", max_output_tokens: "abc" },
      { id: "negative", context_window: -1, max_output_tokens: -5 },
      { id: "huge-output", max_output_tokens: 2_000_001 },
      { id: "bad-modalities", modalities: { input: "text" } },
      { id: "empty-inputs", modalities: { input: ["unknown"] } },
      { id: "known-inputs", modalities: { input: ["text", "image", "image"] } },
      { id: "mixed-inputs", modalities: { input: ["text", "image_url", "IMAGE"] } },
      { id: "empty-levels", reasoning_levels: [] },
      { id: "object-levels", reasoning_levels: [{ effort: "low" }, 3] },
      { id: "unknown-levels", reasoning_levels: ["bogus"] },
      { id: "none-and-unknown", reasoning_levels: ["none", "bogus"] },
      { id: "none-and-number", reasoning_levels: ["none", 3] },
      { id: "supported-empty", supported_reasoning_levels: [{}] },
      { id: 42 },
      {},
      "",
      "plain-string",
      { id: "x".repeat(201) },
      { id: "auto/hy3" },
    ],
  };
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  try {
    const models = await discoverProviderModels({
      apiBase: stub.url,
      protocol: "openai-chat",
      apiKey: SECRET,
    });
    assert.deepEqual(models, [
      {
        id: "auto/hy3",
        efforts: ["low", "high", "max"],
        contextWindow: 192000,
        maxOutput: 65536,
      },
      { id: "auto/hy4flash-free", efforts: ["high"] },
      { id: "none-only", efforts: [] },
      { id: "off", efforts: [] },
      { id: "off-string", efforts: [] },
      { id: "silent" },
      { id: "reasoning-true" },
      { id: "supported", efforts: ["low"] },
      { id: "supported-none", efforts: [] },
      { id: "context-length", contextWindow: 128000 },
      { id: "prefers-context-window", contextWindow: 5 },
      { id: "bad-numbers" },
      { id: "negative" },
      { id: "huge-output" },
      { id: "bad-modalities" },
      { id: "empty-inputs" },
      { id: "known-inputs", inputs: ["text", "image"] },
      { id: "mixed-inputs" },
      { id: "empty-levels" },
      { id: "object-levels" },
      { id: "unknown-levels" },
      { id: "none-and-unknown" },
      { id: "none-and-number" },
      { id: "supported-empty" },
      { id: "plain-string" },
    ]);
  } finally {
    await stub.close();
  }
});

test("capability discovery never echoes the key or the response body", async () => {
  const marker = "INTERNAL-PAGE-SECRET-MARKER";
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<html>${marker}</html>`);
  });
  try {
    let message = "";
    await assert.rejects(
      () => discoverProviderModels({ apiBase: stub.url, protocol: "openai-chat", apiKey: SECRET }),
      (err: unknown) => {
        message = err instanceof Error ? err.message : String(err);
        return true;
      },
    );
    assert.match(message, /invalid JSON/i);
    assert.ok(!message.includes(marker), "the upstream body must not be echoed");
    assert.ok(!message.includes(SECRET), "the key must not be echoed");
  } finally {
    await stub.close();
  }
});

test("providers API: export/import, and an import carrying a key is rejected", async () => {
  const h = await openHarness();
  try {
    const provider = await createProvider(h, { defaultModel: "model-x" });
    await h.call("POST", `/api/providers/${provider.id}/key`, { key: SECRET });

    const exported = await h.call("GET", "/api/providers/export");
    assertNoSecret(exported, "export");

    const imported = await h.call("POST", "/api/providers/import", exported.body);
    assert.equal(imported.status, 200, imported.text);
    assert.equal(imported.body.imported, 1);
    assert.equal(imported.body.providers.length, 1);
    assert.equal(imported.body.providers[0].defaultModel, "model-x");
    assertNoSecret(imported, "import");

    const smuggled = await h.call("POST", "/api/providers/import", {
      version: 1,
      providers: [{
        id: "smuggled", name: "Smuggled", protocol: "openai-chat",
        apiBase: "https://smuggled.example.test/v1", key: SECRET,
      }],
    });
    assert.equal(smuggled.status, 400);
    assert.match(smuggled.body.error, /key/i);
    assertNoSecret(smuggled, "import with a key");
    assert.equal(getProvider(h.home, "smuggled"), null, "the rejected import writes nothing");

    const malformed = await h.call("POST", "/api/providers/import", { providers: [{ id: "broken" }] });
    assert.equal(malformed.status, 400);
    assertNoSecret(malformed, "import malformed");
  } finally {
    await h.close();
  }
});

test("POST /api/providers/:id/default-model changes only the default model", async () => {
  const h = await openHarness();
  try {
    const provider = await createProvider(h, {
      models: [{ id: "first" }, { id: "second" }],
      defaultModel: "first",
      pinned: true,
      enabled: false,
    });
    await h.call("POST", `/api/providers/${provider.id}/key`, { key: SECRET });
    const before = getProvider(h.home, provider.id);
    assert.ok(before);

    const set = await h.call("POST", `/api/providers/${provider.id}/default-model`, { model: "second" });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.body.provider.defaultModel, "second");
    assertNoSecret(set, "default-model");
    const after = getProvider(h.home, provider.id);
    assert.ok(after);
    assert.equal(after.defaultModel, "second");
    assert.equal(after.keyRef, before.keyRef, "the key reference is untouched");
    assert.deepEqual(after.models, before.models, "the model list is untouched");
    assert.equal(after.pinned, true);
    assert.equal(after.enabled, false);

    const cleared = await h.call("POST", `/api/providers/${provider.id}/default-model`, { model: null });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(getProvider(h.home, provider.id)?.defaultModel, undefined, "null clears the default");
    assert.equal(readKey(h.home, provider.id), SECRET, "the key is untouched");

    const unknown = await h.call("POST", "/api/providers/nope/default-model", { model: "second" });
    assert.equal(unknown.status, 404);
    assertNoSecret(unknown, "default-model on an unknown provider");

    const tooLong = await h.call("POST", `/api/providers/${provider.id}/default-model`, { model: "m".repeat(201) });
    assert.equal(tooLong.status, 400);
    assert.match(tooLong.body.error, /defaultModel/);

    const missing = await h.call("POST", `/api/providers/${provider.id}/default-model`, {});
    assert.equal(missing.status, 400);
  } finally {
    await h.close();
  }
});

test("providers store helper: describeKey still reports only the four fields", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-provider-api-store-"));
  const profile = saveProvider(home, {
    name: "Direct",
    protocol: "openai-chat",
    apiBase: "https://direct.example.test/v1",
  });
  setKey(home, profile.id, SECRET);
  const description = describeKey(home, profile.id);
  assert.deepEqual(Object.keys(description).sort(), ["configured", "masked", "source", "writable"]);
  assert.ok(!JSON.stringify(description).includes(SECRET));
});

test("a corrupt providers.json keeps /api/settings at 200 with providers_error; /api/providers stays 500", async () => {
  const h = await openHarness();
  try {
    fs.writeFileSync(providersPath(h.home), "{ not json", "utf8");

    const settings = await h.call("GET", "/api/settings");
    assert.equal(settings.status, 200, settings.text);
    assert.match(String(settings.body.providers_error), /not valid JSON/);
    assert.equal(settings.body.provider, "");
    assert.equal(settings.body.values.provider, "");
    assertNoSecret(settings, "GET settings with a corrupt providers store");

    // The provider routes stay fail-closed.
    const providers = await h.call("GET", "/api/providers");
    assert.equal(providers.status, 500);
    assert.match(providers.body.error, /not valid JSON/);
    assertNoSecret(providers, "GET providers with a corrupt providers store");
  } finally {
    await h.close();
  }
});

test("discovery refuses link-local/metadata targets and never echoes the response body", async () => {
  // The classifier keeps private/loopback for local gateways, blocks metadata.
  for (const allowed of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.2",
    "192.168.1.5",
    "::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.5",
  ]) {
    assert.equal(isForbiddenTarget(allowed), false, `${allowed} must stay allowed for discovery`);
  }
  for (const blocked of [
    "169.254.169.254",
    "169.254.2.3",
    "fe80::1",
    "fd00:ec2::254",
    "fd00:ec2::23",
    "100.100.100.200",
    "metadata",
    "metadata.google.internal",
    "::ffff:169.254.169.254",
    "::169.254.169.254",
    "::ffff:169.254.2.3",
    "::ffff:100.100.100.200",
  ]) {
    assert.equal(isForbiddenTarget(blocked), true, `${blocked} must be refused`);
  }

  for (const apiBase of [
    "http://169.254.169.254/latest",
    "http://[::ffff:169.254.169.254]/latest",
    "http://[fe80::1]/v1",
    "http://metadata.google.internal/v1",
    "http://100.100.100.200/latest",
  ]) {
    await assert.rejects(
      () => discoverProviderModels({ apiBase, protocol: "openai-chat", apiKey: SECRET }),
      /link-local|metadata|not allowed/i,
    );
  }

  const marker = "INTERNAL-PAGE-SECRET-MARKER";
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<html>${marker}</html>`);
  });
  try {
    let message = "";
    await assert.rejects(
      () => discoverProviderModels({ apiBase: stub.url, protocol: "openai-chat", apiKey: SECRET }),
      (err: unknown) => {
        message = err instanceof Error ? err.message : String(err);
        return true;
      },
    );
    assert.match(message, /invalid JSON/i);
    assert.match(message, /\d+ bytes/);
    assert.ok(!message.includes(marker), "the upstream body must not be echoed");
    assert.ok(!message.includes(SECRET), "the key must not be echoed");
  } finally {
    await stub.close();
  }
});

test("discovery bounds DNS resolution by its timeout", async () => {
  // A hanging resolver must be cut off by the same window as the request.
  const hanging = Date.now();
  await assert.rejects(
    () =>
      discoverProviderModels(
        { apiBase: "http://slow.example.test/v1", protocol: "openai-chat", apiKey: SECRET },
        {
          timeoutMs: 100,
          resolver: () => new Promise<Array<{ address: string; family: number }>>(() => undefined),
        },
      ),
    /timed out/i,
  );
  assert.ok(Date.now() - hanging < 1500, "a hanging resolver must not outlive the timeout");

  // A non-resolving domain also returns inside the window (timeout or NXDOMAIN).
  const unroutable = Date.now();
  await assert.rejects(
    () =>
      discoverProviderModels(
        {
          apiBase: "http://nexon-does-not-exist.invalid/v1",
          protocol: "openai-chat",
          apiKey: SECRET,
        },
        { timeoutMs: 200 },
      ),
    /timed out|Could not resolve|not allowed/i,
  );
  assert.ok(Date.now() - unroutable < 1700, "DNS must not outlive the timeout window");
});

test("discovery drops model ids longer than 200 characters without truncating", async () => {
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        data: [
          { id: "short" },
          { id: "x".repeat(201) },
          { id: "y".repeat(200) },
        ],
      }),
    );
  });
  try {
    const models = await discoverProviderModels({
      apiBase: stub.url,
      protocol: "openai-chat",
      apiKey: SECRET,
    });
    assert.deepEqual(models.map((model) => model.id), ["short", "y".repeat(200)]);
  } finally {
    await stub.close();
  }
});

test("discovery redacts even a 2-character key in error text", async () => {
  const shortKey = "zz";
  let message = "";
  await assert.rejects(
    () =>
      discoverProviderModels(
        {
          apiBase: "http://zz-secret-host.example/v1",
          protocol: "openai-chat",
          apiKey: shortKey,
        },
        {
          resolver: async () => {
            throw new Error("lookup failed");
          },
        },
      ),
    (err: unknown) => {
      message = err instanceof Error ? err.message : String(err);
      return true;
    },
  );
  assert.ok(message.includes("[redacted]"), message);
  assert.ok(!message.includes(shortKey), message);
});

test("a model can be tested on its own: one shortest request, then the answer or a reason, never the key", async () => {
  // One model answers with a stream, one refuses and echoes the request's key back in its error.
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  const h = await openHarness();
  try {
    const provider = await createProvider(h, {
      apiBase: `${stub.url}/v1`,
      models: [{ id: "auto/good", enabled: true }, { id: "auto/off", enabled: false }],
    });
    await h.call("POST", `/api/providers/${provider.id}/key`, { key: SECRET });

    const good = await h.call("POST", `/api/providers/${provider.id}/model-probe`, { model: "auto/good" });
    assert.equal(good.status, 200, good.text);
    assert.equal(good.body.ok, true);
    assert.equal(good.body.status, 200, "a passing model test reports the HTTP status");
    assert.equal(good.body.reply, "ok");
    assertNoSecret(good, "a passing model test");
    const sent = stub.hits.find((hit) => hit.url === "/v1/chat/completions");
    assert.equal(sent?.headers.authorization, `Bearer ${SECRET}`, "the key travels in a header only");
    const request = JSON.parse(sent?.body ?? "{}");
    assert.equal(request.model, "auto/good", "the request names the model that was asked about");
    assert.equal("tools" in request, false, "a test offers no tools, and omits the field some endpoints refuse when empty");

    const off = await h.call("POST", `/api/providers/${provider.id}/model-probe`, { model: "auto/off" });
    assert.equal(off.body.ok, true, "a disabled model can be tested: that is how one decides to enable it");

    const missing = await h.call("POST", `/api/providers/${provider.id}/model-probe`, {});
    assert.equal(missing.status, 400);
  } finally {
    await h.close();
    await stub.close();
  }
});

test("a model test that is refused reports the status without the key the endpoint echoed", async () => {
  const stub = await startStub((req, res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `rejected ${req.headers.authorization}` }));
  });
  const h = await openHarness();
  try {
    const provider = await createProvider(h, { apiBase: `${stub.url}/v1` });
    await h.call("POST", `/api/providers/${provider.id}/key`, { key: SECRET });
    const refused = await h.call("POST", `/api/providers/${provider.id}/model-probe`, { model: "auto/refuses" });
    assert.equal(refused.status, 200, "the test itself ran; the model is what failed");
    assert.equal(refused.body.ok, false);
    assert.equal(refused.body.status, 401, "the HTTP status the endpoint returned travels with the failure");
    assert.match(refused.body.error, /401/);
    assertNoSecret(refused, "a refused model test");
  } finally {
    await h.close();
    await stub.close();
  }
});

test("a model test that never reached the endpoint reports no HTTP status", async () => {
  const h = await openHarness();
  try {
    const provider = await createProvider(h, { apiBase: "http://127.0.0.1:1/v1" });
    await h.call("POST", `/api/providers/${provider.id}/key`, { key: SECRET });
    const unreachable = await h.call("POST", `/api/providers/${provider.id}/model-probe`, { model: "auto/unreachable" });
    assert.equal(unreachable.status, 200, "the test itself ran; the endpoint is what failed");
    assert.equal(unreachable.body.ok, false);
    assert.equal("status" in unreachable.body, false, "a network failure has no HTTP status to report");
    assertNoSecret(unreachable, "an unreachable model test");
  } finally {
    await h.close();
  }
});

test("the connection test asks a model when the profile has one, and says which check it made", async () => {
  const stub = await startStub((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    // A Messages reply for the question, a list for anything else.
    res.end(req.method === "POST"
      ? JSON.stringify({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } })
      : JSON.stringify({ data: [{ id: "listed-model" }] }));
  });
  const h = await openHarness();
  try {
    // A base without /v1: Messages lives at /v1/messages, which is where a connection test that
    // means something has to land.
    const withModel = await createProvider(h, {
      name: "Has A Model", protocol: "anthropic", apiBase: stub.url, models: ["ask-me"],
    });
    await h.call("POST", `/api/providers/${withModel.id}/key`, { key: SECRET });
    const asked = await h.call("POST", `/api/providers/${withModel.id}/probe`, {});
    assert.equal(asked.status, 200, asked.text);
    assert.equal(asked.body.checked, "chat", "a profile with a model is asked a question, not for its list");
    assert.equal(asked.body.model, "ask-me");
    assert.equal(asked.body.ok, true, asked.text);
    assertNoSecret(asked, "POST probe on a profile with a model");
    assert.ok(
      stub.hits.some((hit) => hit.url === "/v1/messages" && hit.body.includes("ask-me")),
      `the Messages path was asked (${stub.hits.map((hit) => `${hit.url}`).join(", ")})`,
    );

    // No model to ask: only the list can be read, and the answer says so. A loopback list is
    // refused before a socket is opened, so nothing reaches the stub.
    const without = await createProvider(h, { name: "Has No Model", protocol: "anthropic", apiBase: stub.url });
    const listed = await h.call("POST", `/api/providers/${without.id}/probe`, {});
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.body.checked, "models", "a profile with no model can only be asked for its list");
    assert.equal(listed.body.ok, false);
    assert.match(listed.body.error, /loopback, private or link-local/);
    assert.equal(stub.hits.some((hit) => hit.url === "/v1/models"), false, "the refused list probe opened no socket");
  } finally {
    await h.close();
    await stub.close();
  }
});

test("model catalogues share a bounded allowance for per-model instructions", async (t) => {
  let bytes = 900_305;
  t.mock.method(globalThis, "fetch", async () => Response.json({ models: [{ slug: "test-model", base_instructions: "a".repeat(bytes) }] }));
  const discover = (origin: string) => discoverProviderModels({
    apiBase: `${origin}/backend-api/codex`, protocol: "openai-responses", apiKey: null,
    modelsUrl: `${origin}/backend-api/codex/models?client_version=${VERSION}`,
  }, { resolver: async () => [{ address: "192.0.2.1", family: 4 }] });
  for (const origin of ["https://example.org", "https://chatgpt.com"]) {
    bytes = 900_305;
    assert.equal((await discover(origin))[0]?.id, "test-model");
    bytes = 4 * 1024 * 1024;
    await assert.rejects(discover(origin), /larger than 4194304/);
  }
});

test("codex model discovery reads slug, input modalities, context and reasoning levels", async () => {
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      models: [
        {
          slug: "gpt-5.4",
          display_name: "GPT-5.4",
          input_modalities: ["text", "image"],
          context_window: 272000,
          supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
        },
        { slug: "gpt-5.4-mini", input_modalities: ["text"] },
      ],
    }));
  });
  try {
    const models = await discoverProviderModels({
      apiBase: "https://chatgpt.com/backend-api/codex",
      protocol: "openai-responses",
      apiKey: SECRET,
      bearer: true,
      modelsUrl: `${stub.url}/backend-api/codex/models?client_version=${VERSION}`,
    });
    assert.deepEqual(models, [
      {
        id: "gpt-5.4",
        efforts: ["low", "medium", "high"],
        contextWindow: 272000,
        inputs: ["text", "image"],
      },
      { id: "gpt-5.4-mini", inputs: ["text"] },
    ]);
    assert.equal(stub.hits[0].url, `/backend-api/codex/models?client_version=${VERSION}`);
  } finally {
    await stub.close();
  }
});

test("the reachability probe uses an explicit model-list URL and its query", async () => {
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  try {
    const result = await probeProvider(
      {
        apiBase: `${stub.url}/backend-api/codex`,
        protocol: "openai-responses",
        apiKey: SECRET,
        bearer: true,
        headers: { originator: "codex_cli_rs" },
        modelsUrl: `${stub.url}/backend-api/codex/models?client_version=${VERSION}`,
      },
      { allowPrivate: true, timeoutMs: 2000 },
    );
    assert.equal(result.ok, true, result.error);
    assert.equal(stub.hits[0].url, `/backend-api/codex/models?client_version=${VERSION}`);
    assert.equal(stub.hits[0].headers.authorization, `Bearer ${SECRET}`);
    assert.equal(stub.hits[0].headers.originator, "codex_cli_rs");
  } finally {
    await stub.close();
  }
});

test("the codex model-list URL always uses the official endpoint and the request-time version", () => {
  const codex = {
    flow: "device-code" as const,
    tokenUrl: "https://auth.openai.com/oauth/token",
    clientId: "codex-client",
    contract: "openai-codex" as const,
  };
  const expected = `https://chatgpt.com/backend-api/codex/models?client_version=${VERSION}`;
  assert.equal(oauthModelsUrl(codex, VERSION), expected);
  assert.equal(
    oauthModelsUrl({ ...codex, modelsDiscoveryUrl: "https://chatgpt.com/backend-api/codex/models?client_version=0.1.0" }, VERSION),
    expected,
    "a stored old profile URL must not keep an old version",
  );
  assert.equal(
    oauthModelsUrl({ ...codex, modelsDiscoveryUrl: "https://auth.openai.com/models" }, VERSION),
    expected,
    "the official endpoint wins over a stored host",
  );
  assert.equal(
    oauthModelsUrl({ ...codex, contract: "generic", modelsDiscoveryUrl: "https://example.test/models" }, VERSION),
    "https://example.test/models",
    "other contracts keep their stored URL",
  );
  assert.equal(
    oauthModelsUrl({ ...codex, contract: "generic" }, VERSION),
    undefined,
    "other contracts without a stored URL keep falling back to apiBase",
  );
});
